/* Host test for the title dump (app_dump_core.c, app_dump_pkg.c, app_dump_fself.c): the args JSON,
 * the output names, the DLC folder names, the "not running" refusal, a whole PS5 dump of a fake
 * console tree (app0, package sce_sys entries, appmeta, trophy, DLC, dump-info.json), a refusal of
 * an existing folder, a stop part-way (dump-incomplete.txt), decryption through a fake platform
 * (counted failures, the fself and decrypted/ layout, an unsupported firmware), a PS4 dump through a
 * synthetic PFS image, and a dump that goes on: cut off at every step (with what was not written to the
 * drive lost), stopped, of a game that changed, with other options, and a finished one left alone. The
 * kernel half (app_dump_self.c) is its host stub here. */
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/wait.h>
#include <unistd.h>

#include "app_dump.h"
#include "app_dump_gpu.h"
#include "app_dump_int.h"
#include "app_dump_sha256.h"

static int fails;
#define CHECK(cond)                                                                                                    \
    do {                                                                                                               \
        if (!(cond)) {                                                                                                 \
            printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);                                                     \
            fails++;                                                                                                   \
        }                                                                                                              \
    } while (0)

static char g_tmp[512];

static void path_of(char *out, size_t cap, const char *rel) { snprintf(out, cap, "%s/%s", g_tmp, rel); }

static void put(const char *rel, const void *data, size_t n) {
    char p[1024];
    int fd;
    path_of(p, sizeof p, rel);
    if (ad_mkparent(p) != 0) {
        printf("mkparent %s: %s\n", p, strerror(errno));
        exit(2);
    }
    fd = open(p, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd < 0 || ad_write_all(fd, data, n) != 0 || close(fd) != 0) {
        printf("write %s: %s\n", p, strerror(errno));
        exit(2);
    }
}

static void put_str(const char *rel, const char *s) { put(rel, s, strlen(s)); }

/* The file's contents (NUL-terminated, at most cap - 1 bytes), or -1. */
static long get(const char *rel, char *buf, size_t cap) {
    char p[1024];
    ssize_t n;
    int fd;
    path_of(p, sizeof p, rel);
    if ((fd = open(p, O_RDONLY)) < 0) return -1;
    n = read(fd, buf, cap - 1);
    close(fd);
    if (n < 0) return -1;
    buf[n] = '\0';
    return (long)n;
}

static int exists(const char *rel) {
    char p[1024];
    struct stat st;
    path_of(p, sizeof p, rel);
    return lstat(p, &st) == 0;
}

static void rm_rf(const char *p) {
    DIR *d = opendir(p);
    struct dirent *e;
    char sub[1024];
    if (!d) {
        (void)unlink(p);
        return;
    }
    while ((e = readdir(d)) != NULL) {
        struct stat st;
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
        snprintf(sub, sizeof sub, "%s/%s", p, e->d_name);
        if (lstat(sub, &st) == 0 && S_ISDIR(st.st_mode)) rm_rf(sub);
        else (void)unlink(sub);
    }
    closedir(d);
    (void)rmdir(p);
}

/* ---- hooks ---- */

typedef struct {
    uint64_t total_files, total_bytes, files, bytes;
    int cancel_after_files; /* 0 = never */
    int adds;
    uint64_t first_bytes; /* the first report: what was there already, in a dump that goes on */
    char last_note[300];
} prog_t;

/* ---- a console that switches off: the run is a child that ends at the g_cut-th step ---- */

static int g_step, g_cut; /* 0: never */
static void step(void) {
    if (g_cut && ++g_step == g_cut) _exit(42);
}

static int t_cancelled(void *a) {
    prog_t *p = a;
    step();
    return p->cancel_after_files && p->files >= (uint64_t)p->cancel_after_files;
}
static void t_total(void *a, uint64_t f, uint64_t b) {
    prog_t *p = a;
    p->total_files = f;
    p->total_bytes = b;
}
/* The mark of an unfinished dump, looked for at every step of the copy (a console that switches off
 * leaves what is on the drive then, #1380). */
static char g_mark[700];
static int g_steps, g_marked;

static void t_add(void *a, uint64_t f, uint64_t b) {
    if (g_mark[0]) {
        struct stat st;
        g_steps++;
        g_marked += lstat(g_mark, &st) == 0 && st.st_size > 0;
    }
    prog_t *p = a;
    if (!p->adds++) p->first_bytes = b;
    p->files += f;
    p->bytes += b;
    step();
}
static void t_note(void *a, const char *w) { snprintf(((prog_t *)a)->last_note, sizeof ((prog_t *)a)->last_note, "%s", w); }

static app_dump_hooks_t hooks(prog_t *p) {
    app_dump_hooks_t h = {p, t_cancelled, t_total, t_add, t_note};
    memset(p, 0, sizeof *p);
    return h;
}

/* ---- a fake platform: "SELF" files decrypt, "FAIL" files fail, the rest are not SELFs ---- */

static int fake_supported_on = 1;
static uint32_t fake_fw(void) { return 0x13600000u; }
static int fake_supported(void) { return fake_supported_on; }
/* When set, fake_decrypt makes a folder here: where the dump writes its next file is then blocked. */
static char g_block[600];
static int fake_decrypt(int in_fd, int out_fd, int (*cancelled)(void *), void *arg) {
    char magic[4];
    uint8_t elf[0x80];
    ad_ehdr_t *eh = (ad_ehdr_t *)elf;
    ad_phdr_t *ph = (ad_phdr_t *)(elf + sizeof *eh);
    if (cancelled && cancelled(arg)) return APP_DUMP_SELF_CANCELLED;
    if (ad_pread_all(in_fd, magic, 4, 0) != 0) return APP_DUMP_SELF_NOT_SELF;
    if (!memcmp(magic, "FAIL", 4)) return APP_DUMP_SELF_FAILED;
    if (!memcmp(magic, "\x54\x14\xf5\xee", 4)) { /* a real SELF's: as long decrypted as it was */
        struct stat st;
        uint64_t i;
        if (fstat(in_fd, &st) != 0) return APP_DUMP_SELF_FAILED;
        for (i = 0; i + 8 <= (uint64_t)st.st_size; i += 8)
            if (ad_pwrite_all(out_fd, i ? "DECRYPTD" : "\x7f" "ELF1234", 8, (off_t)i) != 0) return APP_DUMP_SELF_FAILED;
        return APP_DUMP_SELF_OK;
    }
    if (memcmp(magic, "SELF", 4) != 0) return APP_DUMP_SELF_NOT_SELF;
    if (g_block[0]) (void)mkdir(g_block, 0777);
    /* A minimal ELF: one PT_LOAD of 8 bytes at 0x78. */
    memset(elf, 0, sizeof elf);
    memcpy(eh->e_ident, "\x7f" "ELF", 4);
    eh->e_ident[4] = 2;
    eh->e_phoff = sizeof *eh;
    eh->e_phnum = 1;
    eh->e_phentsize = sizeof *ph;
    ph->p_type = AD_PT_LOAD;
    ph->p_offset = 0x78;
    ph->p_filesz = 8;
    ph->p_memsz = 8;
    ph->p_align = 0x4000;
    memcpy(elf + 0x78, "DECRYPTD", 8);
    return ad_pwrite_all(out_fd, elf, sizeof elf, 0) == 0 ? APP_DUMP_SELF_OK : APP_DUMP_SELF_FAILED;
}

/* ---- synthetic packages and a PFS image ---- */

static void be32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v >> 24);
    p[1] = (uint8_t)(v >> 16);
    p[2] = (uint8_t)(v >> 8);
    p[3] = (uint8_t)v;
}

/* A CNT with a name table and three entries: a named one, an unnamed one (named by its type) and
 * one whose name climbs out of the folder. Written at `base` of a buffer of `size`. */
static void make_cnt(uint8_t *b, size_t base) {
    static const char names[] = "\0icon0.png\0../../evil.txt\0";
    uint8_t *h = b + base, *e;
    memcpy(h, "\x7f" "CNT", 4);
    h[0x12] = 0;
    h[0x13] = 4; /* table_entries_num (big-endian u16 at 0x12) */
    be32(h + 0x18, 0x200);
    e = h + 0x200;
    /* the name table */
    be32(e + 0x00, 0x0200);
    be32(e + 0x10, 0x300);
    be32(e + 0x14, sizeof names - 1);
    memcpy(h + 0x300, names, sizeof names - 1);
    e += 0x20;
    be32(e + 0x00, 0x1200); /* named icon0.png by the table */
    be32(e + 0x04, 1);
    be32(e + 0x10, 0x400);
    be32(e + 0x14, 4);
    memcpy(h + 0x400, "ICON", 4);
    e += 0x20;
    be32(e + 0x00, 0x0403); /* no name in the table (offset 0 is ""): npbind.dat by type */
    be32(e + 0x10, 0x410);
    be32(e + 0x14, 4);
    memcpy(h + 0x410, "NPBD", 4);
    e += 0x20;
    be32(e + 0x00, 0x1000);
    be32(e + 0x04, 11); /* ../../evil.txt */
    be32(e + 0x10, 0x420);
    be32(e + 0x14, 4);
    memcpy(h + 0x420, "EVIL", 4);
}

#pragma pack(push, 1)
typedef struct {
    uint64_t version, magic;
    uint32_t id[2];
    char fmode, clean, ronly, rsv;
    uint16_t mode, unk1;
    uint32_t blocksz, nbackup;
    uint64_t nblock, ndinode, ndblock, ndinodeblock, superroot_ino;
} t_pfs_hdr;
typedef struct {
    uint16_t mode, nlink;
    uint32_t flags;
    uint64_t size, size_compressed, unix_time[4];
    uint32_t time_nsec[4], uid, gid;
    uint64_t spare[2];
    uint32_t blocks, db[12], ib[5];
} t_inode;
typedef struct {
    uint32_t ino, type, namelen, entsize;
} t_dirent;
#pragma pack(pop)

static size_t dirent_at(uint8_t *blk, size_t at, uint32_t ino, uint32_t type, const char *name) {
    t_dirent d;
    size_t n = strlen(name), es = (sizeof d + n + 1 + 7) & ~(size_t)7;
    d.ino = ino;
    d.type = type;
    d.namelen = (uint32_t)n;
    d.entsize = (uint32_t)es;
    memcpy(blk + at, &d, sizeof d);
    memcpy(blk + at + sizeof d, name, n);
    return at + es;
}

/* super-root (0) -> uroot (1) -> file.bin (2, "hello"), dir "sub" (3) -> deep.txt (4, "deep"),
 * and a "../x" entry that must not be written. Block size 0x1000. */
static void make_pfs(const char *rel) {
    const size_t bs = 0x1000;
    uint8_t *img = calloc(8, bs);
    t_pfs_hdr hd;
    t_inode in[5];
    size_t at;
    memset(&hd, 0, sizeof hd);
    memset(in, 0, sizeof in);
    hd.blocksz = (uint32_t)bs;
    hd.ndinode = 5;
    hd.ndinodeblock = 1;
    hd.superroot_ino = 0;
    memcpy(img, &hd, sizeof hd);
    in[0].blocks = 1, in[0].db[0] = 2, in[0].size = bs;
    in[1].blocks = 1, in[1].db[0] = 3, in[1].size = bs;
    in[2].size = 5, in[2].db[0] = 4;
    in[3].blocks = 1, in[3].db[0] = 5, in[3].size = bs;
    in[4].size = 4, in[4].db[0] = 6;
    memcpy(img + bs, in, sizeof in);
    dirent_at(img + 2 * bs, 0, 1, 3, "uroot");
    at = dirent_at(img + 3 * bs, 0, 2, 2, "file.bin");
    at = dirent_at(img + 3 * bs, at, 3, 3, "sub");
    dirent_at(img + 3 * bs, at, 2, 2, "..");
    memcpy(img + 4 * bs, "hello", 5);
    dirent_at(img + 5 * bs, 0, 4, 2, "deep.txt");
    memcpy(img + 6 * bs, "deep", 4);
    put(rel, img, 8 * bs);
    free(img);
}

/* ---- the console tree ---- */

#define PS5_ID "PPSA01234"
#define DLC_NAME "EP0001-PPSA01234_00-SOUNDTRACK000001-ac"

static void make_ps5_console(void) {
    static uint8_t pkg[0x3000];
    static uint8_t big[3 * 1024 * 1024 + 7];
    size_t i;
    for (i = 0; i < sizeof big; i++) big[i] = (uint8_t)(i * 31u);
    put_str("root/mnt/sandbox/pfsmnt/" PS5_ID "-app0/eboot.bin", "SELF-eboot");
    put_str("root/mnt/sandbox/pfsmnt/" PS5_ID "-app0/sce_sys/param.json", "{\"titleId\":\"" PS5_ID "\"}");
    put("root/mnt/sandbox/pfsmnt/" PS5_ID "-app0/data/big.dat", big, sizeof big);
    put_str("root/mnt/sandbox/pfsmnt/" PS5_ID "-app0/sce_module/libc.prx", "FAIL-libc");
    put_str("root/mnt/sandbox/pfsmnt/" PS5_ID "-app0/sce_module/readme.bin", "not a self");
    put_str("root/mnt/sandbox/pfsmnt/" DLC_NAME "/music/track1.at9", "TRACK");
    put_str("root/mnt/sandbox/pfsmnt/" DLC_NAME "-nest/pfs_image.dat", "nest twin, never dumped");
    put_str("root/mnt/sandbox/pfsmnt/EP0001-PPSA09999_00-OTHERGAME0000001-ac/x", "another title's DLC");
    put_str("root/user/appmeta/" PS5_ID "/icon0.png", "APPMETA-ICON");
    put_str("root/system_data/priv/appmeta/" PS5_ID "/trophy2/npbind.dat", "\x01\x02junkNPWR12345_00\x00\x00more");
    put_str("root/user/trophy2/nobackup/conf/NPWR12345_00/TROPHY.UCP", "TROPHY");
    put_str("root/user/appmeta/addcont/" PS5_ID "/SOUNDTRACK000001/icon0.png", "DLC-ICON");
    /* app.pkg with its CNT at 0x1000, found through app.json's _sc.pkg piece */
    make_cnt(pkg, 0x1000);
    put("root/user/app/" PS5_ID "/app.pkg", pkg, sizeof pkg);
    put_str("root/user/app/" PS5_ID "/app.json",
            "{\"pieces\":[{\"fileOffset\":0,\"fileSize\":4096,\"url\":\"a.pkg\"},"
            "{\"fileOffset\":4096,\"fileSize\":8192,\"url\":\"UP0001-" PS5_ID "_00-X_sc.pkg\"}]}");
}

static app_dump_args_t args(const char *id, const char *dest_rel, int decrypt, int fself, int dlc) {
    app_dump_args_t a;
    memset(&a, 0, sizeof a);
    snprintf(a.title_id, sizeof a.title_id, "%s", id);
    snprintf(a.dest, sizeof a.dest, "%s/%s", g_tmp, dest_rel);
    a.decrypt = decrypt;
    a.fself = fself;
    a.dlc = dlc;
    return a;
}

static void test_args(void) {
    app_dump_args_t a;
    const char *j;
    char out[1100];
    j = "{\"title_id\":\"PPSA01234\",\"dest\":\"/mnt/usb0/ps5upload-dumps\",\"decrypt\":true,\"fself\":false,\"dlc\":false}";
    CHECK(app_dump_parse_args(j, strlen(j), &a) == NULL);
    CHECK(!strcmp(a.title_id, "PPSA01234") && !strcmp(a.dest, "/mnt/usb0/ps5upload-dumps"));
    CHECK(a.decrypt == 1 && a.fself == 0 && a.dlc == 0);
    j = "{\"title_id\":\"CUSA00001\",\"dest\":\"/mnt/ext0/d\"}";
    CHECK(app_dump_parse_args(j, strlen(j), &a) == NULL);
    CHECK(a.decrypt == 0 && a.fself == 0 && a.dlc == 1); /* dlc defaults on */
    j = "{\"title_id\":\"../../etc\",\"dest\":\"/mnt/usb0\"}";
    CHECK(app_dump_parse_args(j, strlen(j), &a) && !strcmp(app_dump_parse_args(j, strlen(j), &a), "dump_bad_title_id"));
    j = "{\"title_id\":\"ppsa01234\",\"dest\":\"/mnt/usb0\"}";
    CHECK(app_dump_parse_args(j, strlen(j), &a) != NULL);
    j = "{\"title_id\":\"PPSA0123\",\"dest\":\"/mnt/usb0\"}";
    CHECK(app_dump_parse_args(j, strlen(j), &a) != NULL);
    j = "{\"title_id\":\"PPSA01234\",\"dest\":\"relative/dir\"}";
    CHECK(app_dump_parse_args(j, strlen(j), &a) && !strcmp(app_dump_parse_args(j, strlen(j), &a), "dump_bad_dest"));
    j = "{\"title_id\":\"PPSA01234\",\"dest\":\"/mnt/usb0\",\"decrypt\":\"yes\"}";
    CHECK(app_dump_parse_args(j, strlen(j), &a) && !strcmp(app_dump_parse_args(j, strlen(j), &a), "dump_bad_args"));

    a = args("PPSA01234", "x", 0, 0, 1);
    snprintf(a.dest, sizeof a.dest, "/mnt/usb0/dumps/");
    CHECK(app_dump_out_path(&a, out, sizeof out) == 0 && !strcmp(out, "/mnt/usb0/dumps/PPSA01234-app"));
    snprintf(a.title_id, sizeof a.title_id, "CUSA00001");
    CHECK(app_dump_out_path(&a, out, sizeof out) == 0 && !strcmp(out, "/mnt/usb0/dumps/CUSA00001"));
    CHECK(app_dump_out_path(&a, out, 10) == -1);

    CHECK(app_dump_dlc_name_ok(DLC_NAME, PS5_ID));
    CHECK(!app_dump_dlc_name_ok(DLC_NAME "-nest", PS5_ID));
    CHECK(!app_dump_dlc_name_ok("EP0001-PPSA09999_00-OTHERGAME0000001-ac", PS5_ID));
    CHECK(!app_dump_dlc_name_ok(PS5_ID "-app0", PS5_ID));

    CHECK(ad_safe_relpath("icon0.png") && ad_safe_relpath("changeinfo/changeinfo.xml"));
    CHECK(!ad_safe_relpath("../x") && !ad_safe_relpath("a/../b") && !ad_safe_relpath("/abs") &&
          !ad_safe_relpath("a//b") && !ad_safe_relpath("") && !ad_safe_relpath("a/") && !ad_safe_relpath("."));
}

static void test_not_running(void) {
    app_dump_args_t a = args("PPSA07777", "nr-dest", 0, 0, 1);
    app_dump_result_t r;
    prog_t p;
    app_dump_hooks_t h = hooks(&p);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_E_NOT_RUNNING);
    CHECK(!strcmp(r.cause, "dump_not_running"));
    CHECK(!exists("nr-dest")); /* nothing written */
}

static void test_ps5_dump(void) {
    app_dump_args_t a = args(PS5_ID, "usb/dumps", 0, 0, 1);
    app_dump_result_t r;
    prog_t p;
    app_dump_hooks_t h = hooks(&p);
    char buf[16384], want[1200];
    long n;
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK);
    snprintf(want, sizeof want, "%s/usb/dumps/" PS5_ID "-app", g_tmp);
    CHECK(!strcmp(r.path, want));
    /* the counted trees: app0's 5 files and the DLC's 1 */
    CHECK(p.total_files == 6 && p.files == 6);
    CHECK(p.total_bytes == p.bytes && p.bytes == sizeof "SELF-eboot" - 1 + sizeof "{\"titleId\":\"" PS5_ID "\"}" - 1 +
                                                      3 * 1024 * 1024 + 7 + sizeof "FAIL-libc" - 1 +
                                                      sizeof "not a self" - 1 + sizeof "TRACK" - 1);
    CHECK(get("usb/dumps/" PS5_ID "-app/data/big.dat", buf, 8) == 7);
    CHECK(get("usb/dumps/" PS5_ID "-app/eboot.bin", buf, sizeof buf) > 0 && !strcmp(buf, "SELF-eboot"));
    /* app0's param.json over the package's; the package's icon replaced by appmeta's */
    CHECK(get("usb/dumps/" PS5_ID "-app/sce_sys/param.json", buf, sizeof buf) > 0 && strstr(buf, PS5_ID));
    CHECK(get("usb/dumps/" PS5_ID "-app/sce_sys/icon0.png", buf, sizeof buf) > 0 && !strcmp(buf, "APPMETA-ICON"));
    CHECK(get("usb/dumps/" PS5_ID "-app/sce_sys/npbind.dat", buf, sizeof buf) > 0 && !strcmp(buf, "NPBD"));
    CHECK(get("usb/dumps/" PS5_ID "-app/sce_sys/trophy2/npbind.dat", buf, sizeof buf) > 0);
    CHECK(get("usb/dumps/" PS5_ID "-app/sce_sys/trophy2/trophy00.ucp", buf, sizeof buf) > 0 && !strcmp(buf, "TROPHY"));
    CHECK(exists("usb/dumps/" PS5_ID "-app/sce_sys/uds"));
    CHECK(!exists("usb/dumps/evil.txt") && !exists("usb/evil.txt") && !exists("usb/dumps/" PS5_ID "-app/evil.txt"));
    /* the DLC beside it, with its appmeta; the -nest twin and another title's DLC left out */
    CHECK(r.dlc_count == 1 && !strcmp(r.dlc[0], DLC_NAME));
    CHECK(get("usb/dumps/" DLC_NAME "/music/track1.at9", buf, sizeof buf) > 0 && !strcmp(buf, "TRACK"));
    CHECK(get("usb/dumps/" DLC_NAME "/sce_sys/icon0.png", buf, sizeof buf) > 0 && !strcmp(buf, "DLC-ICON"));
    CHECK(!exists("usb/dumps/" DLC_NAME "-nest") && !exists("usb/dumps/EP0001-PPSA09999_00-OTHERGAME0000001-ac"));
    CHECK(r.decrypted == 0 && r.decrypt_failed == 0 && !r.decrypt_skipped[0] && !r.fw[0]);
    CHECK(!exists("usb/dumps/" PS5_ID "-app/dump-incomplete.txt"));
    n = get("usb/dumps/" PS5_ID "-app/dump-info.json", buf, sizeof buf);
    CHECK(n > 0 && !strncmp(buf, "{\"title_id\":\"" PS5_ID "\",\"path\":\"", 26));
    CHECK(n > 0 && strstr(buf, "\"dlc\":[\"" DLC_NAME "\"]") && strstr(buf, "\"finished\":") &&
          strstr(buf, "\"decrypt_skipped\":\"\"") && buf[n - 1] == '\n');
    n = app_dump_result_json(&r, PS5_ID, 0, 0, buf, sizeof buf);
    CHECK(n > 0 && !strncmp(buf, "{\"path\":\"", 9) && !strstr(buf, "title_id") && !strstr(buf, "finished"));
    CHECK(strstr(buf, "\"files\":") && strstr(buf, "\"bytes\":") && strstr(buf, "\"decrypted\":0") &&
          strstr(buf, "\"decrypt_failed\":0") && strstr(buf, "\"fw\":\"\"}"));
    CHECK(app_dump_result_json(&r, PS5_ID, 0, 0, buf, 40) == -1);

    /* Again: the folder exists. */
    h = hooks(&p);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_E_EXISTS && !strcmp(r.cause, "dump_exists"));
}

/* #1380: a console that switches off in the middle writes nothing any more, so the mark has to be
 * there from the first file on, for the game and for its DLC, and gone from a whole dump. */
static void test_marked_while_it_runs(void) {
    static const char *const outs[] = {PS5_ID "-app", DLC_NAME};
    unsigned i;
    for (i = 0; i < 2; i++) {
        char dest[32];
        app_dump_result_t r;
        prog_t p;
        app_dump_hooks_t h = hooks(&p);
        snprintf(dest, sizeof dest, "marked%u", i);
        app_dump_args_t a = args(PS5_ID, dest, 0, 0, 1);
        snprintf(g_mark, sizeof g_mark, "%s/%s/%s/dump-incomplete.txt", g_tmp, dest, outs[i]);
        g_steps = g_marked = 0;
        CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK);
        CHECK(g_steps > 0 && g_marked > 0);
        /* The game's own: at every step but those of the DLC after it. */
        if (i == 0) CHECK(g_marked >= 5);
        CHECK(access(g_mark, F_OK) != 0);
        g_mark[0] = 0;
    }
}

static void test_cancel(void) {
    app_dump_args_t a = args(PS5_ID, "cancel", 0, 0, 1);
    app_dump_result_t r;
    prog_t p;
    app_dump_hooks_t h = hooks(&p);
    char buf[512];
    p.cancel_after_files = 2;
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_E_CANCELLED);
    CHECK(!strcmp(r.cause, "dump_cancelled"));
    CHECK(get("cancel/" PS5_ID "-app/dump-incomplete.txt", buf, sizeof buf) > 0 && strstr(buf, "stopped"));
    CHECK(!exists("cancel/" PS5_ID "-app/dump-info.json"));
    CHECK(!exists("cancel/" DLC_NAME)); /* stopped before the DLC */
}

/* A game with more than 32 add-ons: the rest was left out without a word. */
static void test_many_add_ons(void) {
    app_dump_args_t a = args(PS5_ID, "many", 0, 0, 1);
    static app_dump_result_t r;
    prog_t p;
    app_dump_hooks_t h = hooks(&p);
    char rel[256], *json = malloc(APP_DUMP_JSON_MAX);
    int i, n;
    for (i = 0; i < 200; i++) {
        snprintf(rel, sizeof rel, "root/mnt/sandbox/pfsmnt/EP0001-PPSA01234_00-MANY%012d-ac/x.dat", i);
        put_str(rel, "add-on");
    }
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK && r.dlc_count == 201);
    CHECK(p.files == p.total_files && p.bytes == p.total_bytes);
    for (i = 0; i < 200; i++) {
        snprintf(rel, sizeof rel, "many/EP0001-PPSA01234_00-MANY%012d-ac/x.dat", i);
        CHECK(exists(rel));
    }
    n = json ? app_dump_result_json(&r, PS5_ID, 0, 1, json, APP_DUMP_JSON_MAX) : -1;
    CHECK(n > 0 && strstr(json, "MANY000000000000-ac") && strstr(json, "MANY000000000199-ac"));
    free(json);
    /* More than the list holds: an error, never a dump that says done. */
    for (i = 200; i < APP_DUMP_MAX_DLC; i++) {
        snprintf(rel, sizeof rel, "root/mnt/sandbox/pfsmnt/EP0001-PPSA01234_00-MANY%012d-ac/x.dat", i);
        put_str(rel, "add-on");
    }
    a = args(PS5_ID, "toomany", 0, 0, 1);
    h = hooks(&p);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_E_IO && strstr(r.cause, "more than 512 add-ons"));
    CHECK(!exists("toomany"));
    for (i = 0; i < APP_DUMP_MAX_DLC; i++) {
        char full[1024];
        snprintf(rel, sizeof rel, "root/mnt/sandbox/pfsmnt/EP0001-PPSA01234_00-MANY%012d-ac", i);
        path_of(full, sizeof full, rel);
        rm_rf(full);
    }
}

static void test_decrypt(void) {
    app_dump_platform_t keep = app_dump_platform;
    app_dump_args_t a = args(PS5_ID, "dec", 1, 0, 0);
    app_dump_result_t r;
    prog_t p;
    app_dump_hooks_t h = hooks(&p);
    char buf[512];
    app_dump_platform.fw_version = fake_fw;
    app_dump_platform.decrypt_supported = fake_supported;
    app_dump_platform.decrypt_self = fake_decrypt;

    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK);
    CHECK(!strcmp(r.fw, "0x13600000"));
    CHECK(r.decrypted == 1 && r.decrypt_failed == 1 && !r.decrypt_skipped[0]);
    CHECK(r.dlc_count == 0 && !exists("dec/" DLC_NAME));
    /* 5 copied + 3 SELF candidates (eboot.bin, libc.prx, readme.bin) */
    CHECK(p.total_files == 8 && p.files == 8 && p.bytes == p.total_bytes);
    CHECK(get("dec/" PS5_ID "-app/eboot.bin", buf, sizeof buf) == 0x80 && !memcmp(buf, "\x7f" "ELF", 4));
    CHECK(get("dec/" PS5_ID "-app/sce_module/libc.prx", buf, sizeof buf) > 0 && !strcmp(buf, "FAIL-libc"));
    CHECK(get("dec/" PS5_ID "-app/sce_module/readme.bin", buf, sizeof buf) > 0 && !strcmp(buf, "not a self"));
    CHECK(!exists("dec/" PS5_ID "-app/eboot.bin.ps5u-part") && !exists("dec/" PS5_ID "-app/decrypted"));

    /* fself: the fake-signed SELF in the dump, the ELF under decrypted/ */
    a = args(PS5_ID, "fself", 1, 1, 0);
    h = hooks(&p);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK && r.decrypted == 1);
    CHECK(get("fself/" PS5_ID "-app/decrypted/eboot.bin", buf, sizeof buf) == 0x80 && !memcmp(buf, "\x7f" "ELF", 4));
    CHECK(get("fself/" PS5_ID "-app/eboot.bin", buf, sizeof buf) > 0x80 && !memcmp(buf, "\x54\x14\xf5\xee", 4));
    CHECK(!exists("fself/" PS5_ID "-app/decrypted/sce_module/libc.prx"));

    /* Neither the fake-signed file nor the ELF can be written in its place: a failure that is
     * counted, and the encrypted copy is still whole. */
    a = args(PS5_ID, "fselfbad", 1, 1, 0);
    h = hooks(&p);
    snprintf(g_block, sizeof g_block, "%s/" PS5_ID "-app/eboot.bin.ps5u-part", a.dest);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK && r.decrypted == 0 && r.decrypt_failed == 2);
    CHECK(get("fselfbad/" PS5_ID "-app/eboot.bin", buf, sizeof buf) > 0 && !memcmp(buf, "SELF", 4));
    g_block[0] = 0;

    /* A firmware without a pager entry: the plain copy, and a success that says why. */
    fake_supported_on = 0;
    a = args(PS5_ID, "nofw", 1, 1, 0);
    h = hooks(&p);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK);
    CHECK(!strcmp(r.decrypt_skipped, "dump_decrypt_unsupported_fw") && r.decrypted == 0);
    CHECK(get("nofw/" PS5_ID "-app/eboot.bin", buf, sizeof buf) > 0 && !strcmp(buf, "SELF-eboot"));
    CHECK(p.total_files == 5);
    fake_supported_on = 1;
    app_dump_platform = keep;

    /* The host stub never decrypts. */
    CHECK(app_dump_platform.decrypt_supported() == 0 && app_dump_platform.fw_version() == 0);
}

/* ---- lite (#1263): the mounted tree with the lite dump laid over it is the full dump ---- */

/* `src` copied over `dst` (absolute paths), replacing files: what the engine does on the computer. */
static void overlay(const char *src, const char *dst) {
    DIR *d = opendir(src);
    struct dirent *e;
    char sp[1024], dp[1024];
    if (!d) return;
    (void)ad_mkdirs(dst);
    while ((e = readdir(d)) != NULL) {
        struct stat st;
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
        snprintf(sp, sizeof sp, "%s/%s", src, e->d_name);
        snprintf(dp, sizeof dp, "%s/%s", dst, e->d_name);
        if (stat(sp, &st) != 0) continue;
        if (S_ISDIR(st.st_mode)) {
            overlay(sp, dp);
        } else {
            int in = open(sp, O_RDONLY);
            CHECK(in >= 0 && ad_copy_range(in, 0, (uint64_t)st.st_size, dp, NULL, 0) == 0);
            if (in >= 0) close(in);
        }
    }
    closedir(d);
}

/* 1 when the two trees hold the same files with the same bytes (dump-info.json left out: its
 * counts differ by design). Says which file differs. */
static int same_tree(const char *a, const char *b, int depth) {
    DIR *d;
    struct dirent *e;
    char ap[1024], bp[1024];
    int ok = 1, pass;
    if (depth > 16) return 0;
    for (pass = 0; pass < 2; pass++) {
        const char *x = pass ? b : a, *y = pass ? a : b;
        if (!(d = opendir(x))) return 0;
        while ((e = readdir(d)) != NULL) {
            struct stat sx, sy;
            if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..") || !strcmp(e->d_name, "dump-info.json")) continue;
            snprintf(ap, sizeof ap, "%s/%s", x, e->d_name);
            snprintf(bp, sizeof bp, "%s/%s", y, e->d_name);
            if (stat(ap, &sx) != 0 || stat(bp, &sy) != 0 || S_ISDIR(sx.st_mode) != S_ISDIR(sy.st_mode)) {
                printf("  only in %s: %s\n", x, e->d_name);
                ok = 0;
                continue;
            }
            if (S_ISDIR(sx.st_mode)) {
                if (!pass && !same_tree(ap, bp, depth + 1)) ok = 0;
            } else if (!pass) {
                static char ba[4 * 1024 * 1024], bb[4 * 1024 * 1024];
                int fa = open(ap, O_RDONLY), fb = open(bp, O_RDONLY);
                ssize_t na = fa >= 0 ? read(fa, ba, sizeof ba) : -1, nb = fb >= 0 ? read(fb, bb, sizeof bb) : -1;
                if (fa >= 0) close(fa);
                if (fb >= 0) close(fb);
                if (na < 0 || na != nb || memcmp(ba, bb, (size_t)na) != 0) {
                    printf("  differs: %s\n", ap);
                    ok = 0;
                }
            }
        }
        closedir(d);
    }
    return ok;
}

/* One lite run against the full dump made with the same choices. */
static void check_lite(int decrypt, int fself) {
    char full_rel[64], lite_rel[64], made_rel[64], p1[1024], p2[1024], m[1024], buf[16384];
    app_dump_args_t a;
    app_dump_result_t r;
    prog_t p;
    app_dump_hooks_t h;
    snprintf(full_rel, sizeof full_rel, "litefull%d%d", decrypt, fself);
    snprintf(lite_rel, sizeof lite_rel, "lite%d%d", decrypt, fself);
    snprintf(made_rel, sizeof made_rel, "litemade%d%d", decrypt, fself);
    a = args(PS5_ID, full_rel, decrypt, fself, 1);
    h = hooks(&p);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK);

    a = args(PS5_ID, lite_rel, decrypt, fself, 1);
    a.lite = 1;
    h = hooks(&p);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK);
    /* Nothing the computer reads itself is here: no big data, and no plain copy of an executable. */
    snprintf(p1, sizeof p1, "%s/" PS5_ID "-app/data/big.dat", lite_rel);
    CHECK(!exists(p1));
    snprintf(p1, sizeof p1, "%s/" PS5_ID "-app/sce_module/readme.bin", lite_rel);
    CHECK(!exists(p1));
    snprintf(p1, sizeof p1, "%s/" DLC_NAME "/music/track1.at9", lite_rel);
    CHECK(!exists(p1));
    /* The package's param.json is the mounted one's to give: pruned here. */
    snprintf(p1, sizeof p1, "%s/" PS5_ID "-app/sce_sys/param.json", lite_rel);
    CHECK(!exists(p1));
    CHECK(r.source_bytes == sizeof "SELF-eboot" - 1 + sizeof "{\"titleId\":\"" PS5_ID "\"}" - 1 + 3 * 1024 * 1024 + 7 +
                                sizeof "FAIL-libc" - 1 + sizeof "not a self" - 1 + sizeof "TRACK" - 1);
    CHECK(r.dlc_count == 1);
    CHECK(app_dump_result_json(&r, PS5_ID, 0, 0, buf, sizeof buf) > 0 && strstr(buf, "\"source_bytes\":"));

    /* What the engine does: the mounted trees, then the lite dump over them. */
    path_of(m, sizeof m, "root/mnt/sandbox/pfsmnt/" PS5_ID "-app0");
    snprintf(p1, sizeof p1, "%s/%s/" PS5_ID "-app", g_tmp, made_rel);
    overlay(m, p1);
    snprintf(p2, sizeof p2, "%s/%s/" PS5_ID "-app", g_tmp, lite_rel);
    overlay(p2, p1);
    path_of(m, sizeof m, "root/mnt/sandbox/pfsmnt/" DLC_NAME);
    snprintf(p1, sizeof p1, "%s/%s/" DLC_NAME, g_tmp, made_rel);
    overlay(m, p1);
    snprintf(p2, sizeof p2, "%s/%s/" DLC_NAME, g_tmp, lite_rel);
    overlay(p2, p1);

    snprintf(p1, sizeof p1, "%s/%s", g_tmp, made_rel);
    snprintf(p2, sizeof p2, "%s/%s", g_tmp, full_rel);
    if (!same_tree(p1, p2, 0)) printf("  lite (decrypt %d, fself %d) differs from the full dump\n", decrypt, fself);
    CHECK(same_tree(p1, p2, 0));
}

static void test_lite(void) {
    app_dump_platform_t keep = app_dump_platform;
    app_dump_args_t a;
    app_dump_result_t r;
    prog_t p;
    app_dump_hooks_t h;
    char buf[256];
    check_lite(0, 0);
    app_dump_platform.fw_version = fake_fw;
    app_dump_platform.decrypt_supported = fake_supported;
    app_dump_platform.decrypt_self = fake_decrypt;
    check_lite(1, 0);
    check_lite(1, 1);
    app_dump_platform = keep;
    /* A PS4 title is refused: it is read out of its package image on the console. */
    a = args("CUSA00900", "lite4", 0, 0, 0);
    a.lite = 1;
    h = hooks(&p);
    CHECK(app_dump_run(&a, &h, &r) != APP_DUMP_OK);
    CHECK(!strcmp(r.cause, "dump_lite_ps5_only") || !strcmp(r.cause, "dump_not_running"));
    /* The args read "lite". */
    snprintf(buf, sizeof buf, "{\"title_id\":\"" PS5_ID "\",\"dest\":\"/data/x\",\"lite\":true}");
    CHECK(app_dump_parse_args(buf, strlen(buf), &a) == NULL && a.lite == 1);
    snprintf(buf, sizeof buf, "{\"title_id\":\"" PS5_ID "\",\"dest\":\"/data/x\"}");
    CHECK(app_dump_parse_args(buf, strlen(buf), &a) == NULL && a.lite == 0);
}

/* ---- files the title lists whose data is not on the console (#1338) ---- */

static int fake_absent(const char *path, uint64_t size) {
    const char *name = strrchr(path, '/');
    return size > 0 && name && (!strcmp(name, "/big.dat") || !strcmp(name, "/libc.prx"));
}

static void test_missing(void) {
    app_dump_platform_t keep = app_dump_platform;
    int (*real)(const char *, uint64_t) = app_dump_absent;
    app_dump_args_t a = args(PS5_ID, "miss", 0, 0, 1);
    app_dump_result_t r;
    prog_t p;
    app_dump_hooks_t h = hooks(&p);
    char buf[16384];
    uint64_t gone = 3 * 1024 * 1024 + 7 + sizeof "FAIL-libc" - 1;
    int lite;

    /* What is there is never called missing, an empty file and one of several probes included. */
    path_of(buf, sizeof buf, "root/mnt/sandbox/pfsmnt/" PS5_ID "-app0/data/big.dat");
    CHECK(real(buf, 3 * 1024 * 1024 + 7) == 0 && real(buf, 0) == 0 && real(buf, 1) == 0);
    CHECK(real("/nonexistent/x", 5) == 0);

    app_dump_absent = fake_absent;
    app_dump_platform.fw_version = fake_fw;
    app_dump_platform.decrypt_supported = fake_supported;
    app_dump_platform.decrypt_self = fake_decrypt;
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK);
    CHECK(r.missing == 2 && r.missing_bytes == gone);
    CHECK(p.total_files == 4 && p.files == 4 && p.bytes == p.total_bytes);
    CHECK(!exists("miss/" PS5_ID "-app/data/big.dat") && !exists("miss/" PS5_ID "-app/sce_module/libc.prx"));
    CHECK(exists("miss/" PS5_ID "-app/eboot.bin") && exists("miss/" PS5_ID "-app/sce_module/readme.bin"));
    CHECK(get("miss/" PS5_ID "-app/dump-missing.txt", buf, sizeof buf) > 0);
    CHECK(strstr(buf, "data/big.dat\n") && strstr(buf, "sce_module/libc.prx\n") && strlen(buf) == 13 + 20);
    CHECK(!exists("miss/" DLC_NAME "/dump-missing.txt")); /* nothing missing in the DLC */
    CHECK(get("miss/" PS5_ID "-app/dump-info.json", buf, sizeof buf) > 0 && strstr(buf, "\"missing\":2,"));

    /* Decrypting: a missing executable is neither read nor counted as failed. */
    for (lite = 0; lite < 2; lite++) {
        a = args(PS5_ID, lite ? "miss-lite" : "miss-dec", 1, 0, 1);
        a.lite = lite;
        h = hooks(&p);
        CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK);
        CHECK(r.missing == 2 && r.decrypted == 1 && r.decrypt_failed == 0);
    }
    CHECK(get("miss-lite/" PS5_ID "-app/dump-missing.txt", buf, sizeof buf) > 0 && strstr(buf, "data/big.dat\n"));
    CHECK(r.source_bytes == sizeof "SELF-eboot" - 1 + sizeof "{\"titleId\":\"" PS5_ID "\"}" - 1 +
                                sizeof "not a self" - 1 + sizeof "TRACK" - 1);
    app_dump_absent = real;
    app_dump_platform = keep;
}

/* A PS4 game and its update share a folder: the list keeps what each of them lacks. */
static void test_missing_with_patch(void) {
    int (*real)(const char *, uint64_t) = app_dump_absent;
    app_dump_args_t a = args("CUSA00003", "ps4m", 0, 0, 0);
    app_dump_result_t r;
    prog_t p;
    app_dump_hooks_t h = hooks(&p);
    char buf[512];
    put_str("root/mnt/sandbox/pfsmnt/CUSA00003-app0/eboot.bin", "GAME");
    put_str("root/mnt/sandbox/pfsmnt/CUSA00003-app0/big.dat", "gone");
    put_str("root/mnt/sandbox/pfsmnt/CUSA00003-patch0/data.bin", "NEW");
    app_dump_absent = fake_absent;
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK && r.missing == 1);
    CHECK(get("ps4m/CUSA00003/dump-missing.txt", buf, sizeof buf) == 8 && !strcmp(buf, "big.dat\n"));
    put_str("root/mnt/sandbox/pfsmnt/CUSA00003-patch0/libc.prx", "gone too");
    a = args("CUSA00003", "ps4m2", 0, 0, 0);
    h = hooks(&p);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK && r.missing == 2);
    CHECK(get("ps4m2/CUSA00003/dump-missing.txt", buf, sizeof buf) == 17 && !strcmp(buf, "big.dat\nlibc.prx\n"));
    app_dump_absent = real;
}

static ino_t g_hole_ino;
static ssize_t hole_pread(int fd, void *buf, size_t n, off_t off) {
    struct stat st;
    if (fstat(fd, &st) == 0 && st.st_ino == g_hole_ino) {
        errno = 0x5f;
        return -1;
    }
    return pread(fd, buf, n, off);
}

/* A part that is missing between two looks shows only when the file is copied: left out then too. */
static void test_missing_found_late(void) {
    app_dump_args_t a = args(PS5_ID, "late", 0, 0, 1);
    app_dump_result_t r;
    prog_t p;
    app_dump_hooks_t h = hooks(&p);
    struct stat st;
    char buf[512];
    path_of(buf, sizeof buf, "root/mnt/sandbox/pfsmnt/" PS5_ID "-app0/data/big.dat");
    CHECK(stat(buf, &st) == 0);
    g_hole_ino = st.st_ino;
    ad_pread = hole_pread;
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK);
    ad_pread = pread;
    CHECK(r.missing == 1 && r.missing_bytes == (uint64_t)st.st_size && p.files == p.total_files);
    CHECK(!exists("late/" PS5_ID "-app/data/big.dat") && exists("late/" PS5_ID "-app/eboot.bin"));
    CHECK(get("late/" PS5_ID "-app/dump-missing.txt", buf, sizeof buf) == 13 && !strcmp(buf, "data/big.dat\n"));
    CHECK(get("late/" PS5_ID "-app/dump-info.json", buf, sizeof buf) > 0 && strstr(buf, "\"missing\":1,"));
}

static void test_elf2fself(void) {
    uint8_t elf[0x100];
    ad_ehdr_t *eh = (ad_ehdr_t *)elf;
    ad_phdr_t *ph = (ad_phdr_t *)(elf + sizeof *eh);
    char in[1024], out[1024], buf[4096];
    long n;
    SHA256_CTX ctx;
    uint8_t dig[SHA256_BLOCK_SIZE];
    static const uint8_t abc[SHA256_BLOCK_SIZE] = {0xba, 0x78, 0x16, 0xbf, 0x8f, 0x01, 0xcf, 0xea, 0x41, 0x41, 0x40,
                                                   0xde, 0x5d, 0xae, 0x22, 0x23, 0xb0, 0x03, 0x61, 0xa3, 0x96, 0x17,
                                                   0x7a, 0x9c, 0xb4, 0x10, 0xff, 0x61, 0xf2, 0x00, 0x15, 0xad};
    sha256_init(&ctx);
    sha256_update(&ctx, (const uint8_t *)"abc", 3);
    sha256_final(&ctx, dig);
    CHECK(!memcmp(dig, abc, sizeof abc));
    memset(elf, 0, sizeof elf);
    memcpy(eh->e_ident, "\x7f" "ELF", 4);
    eh->e_phoff = sizeof *eh;
    eh->e_phnum = 2;
    ph[0].p_type = AD_PT_LOAD;
    ph[0].p_offset = 0xC0;
    ph[0].p_filesz = 0x40;
    ph[1].p_type = AD_PT_SCE_VERSION;
    ph[1].p_offset = 0xF0;
    ph[1].p_filesz = 0x10;
    put("fs/in.elf", elf, sizeof elf);
    path_of(in, sizeof in, "fs/in.elf");
    path_of(out, sizeof out, "fs/out.self");
    CHECK(app_dump_elf2fself(in, out) == 0);
    n = get("fs/out.self", buf, sizeof buf);
    CHECK(n > 0x100 && !memcmp(buf, "\x54\x14\xf5\xee", 4));
    put_str("fs/notelf", "nope");
    path_of(in, sizeof in, "fs/notelf");
    path_of(out, sizeof out, "fs/notelf.self");
    CHECK(app_dump_elf2fself(in, out) == -1 && !exists("fs/notelf.self"));
}

static void test_ps4_dump(void) {
    static uint8_t pkg[0x1000];
    app_dump_args_t a = args("CUSA00001", "ps4", 0, 0, 1);
    app_dump_result_t r;
    prog_t p;
    app_dump_hooks_t h = hooks(&p);
    char buf[512];
    uint64_t f = 0, b = 0;
    char img[1024];
    put_str("root/mnt/sandbox/pfsmnt/CUSA00001-app0/eboot.bin", "mounted, not copied: the image is");
    make_pfs("root/mnt/sandbox/pfsmnt/CUSA00001-app0-nest/pfs_image.dat");
    put_str("root/system_data/priv/appmeta/CUSA00001/nptitle.dat", "NPTITLE");
    make_cnt(pkg, 0);
    put("root/user/app/CUSA00001/app.pkg", pkg, sizeof pkg);

    path_of(img, sizeof img, "root/mnt/sandbox/pfsmnt/CUSA00001-app0-nest/pfs_image.dat");
    CHECK(app_dump_unpfs(img, NULL, 1, NULL, &f, &b) == 0 && f == 2 && b == 9);

    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK);
    CHECK(p.total_files == 2 && p.files == 2 && p.bytes == 9);
    CHECK(get("ps4/CUSA00001/file.bin", buf, sizeof buf) == 5 && !strcmp(buf, "hello"));
    CHECK(get("ps4/CUSA00001/sub/deep.txt", buf, sizeof buf) == 4 && !strcmp(buf, "deep"));
    CHECK(!exists("ps4/CUSA00001/eboot.bin")); /* the image, not the mount */
    CHECK(get("ps4/CUSA00001/sce_sys/icon0.png", buf, sizeof buf) == 4 && !strcmp(buf, "ICON"));
    CHECK(get("ps4/CUSA00001/sce_sys/nptitle.dat", buf, sizeof buf) > 0 && !strcmp(buf, "NPTITLE"));
    CHECK(!exists("ps4/evil.txt") && !exists("evil.txt"));
    CHECK(exists("ps4/CUSA00001/dump-info.json"));
}

/* A param.sfo with APP_VER then CATEGORY (both utf-8 text, slots of 8 and 4). */
static size_t make_sfo(uint8_t *b, const char *category) {
    static const char keys[] = "APP_VER\0CATEGORY\0\0\0"; /* 20 bytes, 4-aligned */
    size_t kt = 0x14 + 2 * 16, dt = kt + 20;
    memset(b, 0, dt + 12);
    memcpy(b, "\0PSF\x01\x01\0\0", 8);
    b[8] = (uint8_t)kt;
    b[12] = (uint8_t)dt;
    b[16] = 2;
    /* APP_VER: key 0, utf-8, len 6, max 8, data 0 */
    b[0x14 + 2] = 0x04, b[0x14 + 3] = 0x02, b[0x14 + 4] = 6, b[0x14 + 8] = 8;
    /* CATEGORY: key 8, utf-8, len 3, max 4, data 8 */
    b[0x24] = 8, b[0x26] = 0x04, b[0x27] = 0x02, b[0x28] = 3, b[0x2c] = 4, b[0x30] = 8;
    memcpy(b + kt, keys, 20);
    memcpy(b + dt, "01.09", 6);
    memcpy(b + dt + 8, category, 3);
    return dt + 12;
}

/* A PS4 title running with its update: the dump is the whole game, so its param.sfo (the update's)
 * says CATEGORY gd, APP_VER kept. Only gp changes; a malformed file is refused. */
static void test_ps4_dump_with_patch(void) {
    app_dump_args_t a = args("CUSA00002", "ps4p", 0, 0, 0);
    app_dump_result_t r;
    prog_t p;
    app_dump_hooks_t h = hooks(&p);
    uint8_t sfo[256];
    char buf[512], path[1024];
    size_t n;
    put_str("root/mnt/sandbox/pfsmnt/CUSA00002-app0/eboot.bin", "GAME");
    put_str("root/mnt/sandbox/pfsmnt/CUSA00002-app0/data.bin", "OLD");
    n = make_sfo(sfo, "gd");
    put("root/mnt/sandbox/pfsmnt/CUSA00002-app0/sce_sys/param.sfo", sfo, n);
    put_str("root/mnt/sandbox/pfsmnt/CUSA00002-patch0/data.bin", "NEW");
    n = make_sfo(sfo, "gp");
    put("root/mnt/sandbox/pfsmnt/CUSA00002-patch0/sce_sys/param.sfo", sfo, n);

    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK);
    CHECK(get("ps4p/CUSA00002/eboot.bin", buf, sizeof buf) == 4);
    CHECK(get("ps4p/CUSA00002/data.bin", buf, sizeof buf) == 3 && !strcmp(buf, "NEW"));
    CHECK(get("ps4p/CUSA00002/sce_sys/param.sfo", buf, sizeof buf) == (long)n);
    CHECK(!memcmp(buf + 0x14 + 32 + 20, "01.09", 6));
    CHECK(!memcmp(buf + 0x14 + 32 + 28, "gd\0", 3));
    CHECK(!memcmp(buf, sfo, 0x14 + 32 + 28)); /* nothing else moved */

    /* only gp turns into gd; a gd file, a short file and a missing one are left alone */
    put("fs/gd.sfo", sfo, make_sfo(sfo, "gd"));
    path_of(path, sizeof path, "fs/gd.sfo");
    CHECK(ad_sfo_swap_category(path, "gp", "gd") == 0);
    put("fs/gp.sfo", sfo, make_sfo(sfo, "gp"));
    path_of(path, sizeof path, "fs/gp.sfo");
    CHECK(ad_sfo_swap_category(path, "gp", "gd") == 1);
    CHECK(get("fs/gp.sfo", buf, sizeof buf) > 0 && !memcmp(buf + 0x14 + 32 + 28, "gd\0", 3));
    put("fs/short.sfo", sfo, 0x18);
    path_of(path, sizeof path, "fs/short.sfo");
    CHECK(ad_sfo_swap_category(path, "gp", "gd") == -1);
    path_of(path, sizeof path, "fs/none.sfo");
    CHECK(ad_sfo_swap_category(path, "gp", "gd") == -1);
}

/* ---- a dump that was cut off goes on ---- */

#define GO_ID "PPSA05555"
#define GO4_ID "CUSA05555"
#define GO_APP "root/mnt/sandbox/pfsmnt/" GO_ID "-app0/"
#define GO_DLC1 "EP0001-PPSA05555_00-ADDON00000000001-ac"
#define GO_DLC2 "EP0001-PPSA05555_00-ADDON00000000002-ac"

static void no_sync(void) {}

/* `n` bytes that differ from file to file. */
static void put_n(const char *rel, const char *head, size_t n) {
    uint8_t *b = malloc(n);
    size_t i, h = strlen(head);
    for (i = 0; i < n; i++) b[i] = i < h ? (uint8_t)head[i] : (uint8_t)(i * 7u + n + i / 251u);
    put(rel, b, n);
    free(b);
}

static void make_go_console(void) {
    static uint8_t pkg[0x3000];
    put_str(GO_APP "eboot.bin", "SELF-eboot");
    put_n(GO_APP "sce_module/core.prx", "\x54\x14\xf5\xee", 4096); /* as long once it is decrypted */
    put_str(GO_APP "sce_module/libc.prx", "FAIL-libc");
    put_n(GO_APP "data/level.bin", "no self", 6000);
    put_n(GO_APP "data/a.dat", "A", 3000);
    put_n(GO_APP "data/b.dat", "B", 5000);
    put_n(GO_APP "data/deep/c.dat", "C", 2000);
    put_n(GO_APP "data/deep/gone.dat", "gone", 2500);
    put_str(GO_APP "data/tiny.txt", "tiny");
    put(GO_APP "data/empty.txt", "", 0);
    put_n(GO_APP "movie.mp4", "M", 7000);
    put_str(GO_APP "sce_sys/param.json", "{\"contentVersion\":\"01.000.000\"}");
    put_n(GO_APP "sce_sys/icon0.png", "app0's own", 3000); /* the appmeta's goes over it, as long */
    put_n("root/user/appmeta/" GO_ID "/icon0.png", "the appmeta's", 3000);
    put_str("root/system_data/priv/appmeta/" GO_ID "/trophy2/npbind.dat", "\x01\x02junkNPWR55555_00\x00\x00more");
    put_n("root/user/trophy2/nobackup/conf/NPWR55555_00/TROPHY.UCP", "TROPHY", 2000);
    make_cnt(pkg, 0x1000);
    put("root/user/app/" GO_ID "/app.pkg", pkg, sizeof pkg);
    put_str("root/user/app/" GO_ID "/app.json", "{\"pieces\":[{\"fileOffset\":4096,\"url\":\"X_sc.pkg\"}]}");
    put_n("root/mnt/sandbox/pfsmnt/" GO_DLC1 "/one.dat", "1", 4000);
    put_str("root/mnt/sandbox/pfsmnt/" GO_DLC1 "/one.txt", "one");
    put_n("root/mnt/sandbox/pfsmnt/" GO_DLC2 "/two.dat", "2", 4500);
    put_n("root/mnt/sandbox/pfsmnt/" GO_DLC2 "/plug.prx", "\x54\x14\xf5\xee", 2048);
    put_str("root/user/appmeta/addcont/" GO_ID "/ADDON00000000002/icon0.png", "DLC-ICON");
    /* A PS4 game out of its image, its update over it: files of both with the same length. */
    put_str("root/mnt/sandbox/pfsmnt/" GO4_ID "-app0/file.bin", "SELF-the image's");
    make_pfs("root/mnt/sandbox/pfsmnt/" GO4_ID "-app0-nest/pfs_image.dat");
    put_str("root/mnt/sandbox/pfsmnt/" GO4_ID "-patch0/file.bin", "HELLO");
    put_n("root/mnt/sandbox/pfsmnt/" GO4_ID "-patch0/sub/new.dat", "new", 3000);
    put_n("root/mnt/sandbox/pfsmnt/" GO4_ID "-patch0/sub/deep.txt", "deep", 1500);
    /* The same without an image. */
    put_n("root/mnt/sandbox/pfsmnt/CUSA05556-app0/x.bin", "\x54\x14\xf5\xee", 4000);
    put_n("root/mnt/sandbox/pfsmnt/CUSA05556-app0/y.dat", "game", 4000);
    put_str("root/mnt/sandbox/pfsmnt/CUSA05556-patch0/a0.dat", "before x.bin or behind it, by the order");
    put_n("root/mnt/sandbox/pfsmnt/CUSA05556-patch0/x.bin", "update", 4000);
    put_n("root/mnt/sandbox/pfsmnt/CUSA05556-patch0/y.dat", "update", 4000);
    put_str("root/mnt/sandbox/pfsmnt/CUSA05556-patch0/eboot.bin", "SELF-update");
    put_str("root/mnt/sandbox/pfsmnt/CUSA05556-patch0/a1.dat", "the drive lists them in");
    put_str("root/mnt/sandbox/pfsmnt/CUSA05556-patch0/n1.dat", "x.bin must not be the last one");
    put_str("root/mnt/sandbox/pfsmnt/CUSA05556-patch0/z1.dat", "in either order");
}

static int same_time(struct timespec a, struct timespec b) { return a.tv_sec == b.tv_sec && a.tv_nsec == b.tv_nsec; }

/* What reached the drive, a line for each file: the child writes it, the parent reads it. */
typedef struct {
    ino_t ino;
    off_t size;
    struct timespec at;
} synced_t;
static int g_synced = -1;

static void note_synced(const struct stat *st) {
    synced_t s;
    memset(&s, 0, sizeof s);
    s.ino = st->st_ino;
    s.size = st->st_size;
    s.at = st->st_mtim;
    if (write(g_synced, &s, sizeof s) != (ssize_t)sizeof s) _exit(3);
}

static int cut_fsync(int fd) {
    struct stat st;
    step();
    if (g_synced >= 0 && fstat(fd, &st) == 0 && S_ISREG(st.st_mode)) note_synced(&st);
    step();
    return 0;
}

static char g_dest[700];
static void sync_all(const char *dir) {
    DIR *d = opendir(dir);
    struct dirent *e;
    char p[1400];
    while (d && (e = readdir(d)) != NULL) {
        struct stat st;
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
        snprintf(p, sizeof p, "%s/%s", dir, e->d_name);
        if (lstat(p, &st) != 0) continue;
        if (S_ISDIR(st.st_mode)) sync_all(p);
        else note_synced(&st);
    }
    if (d) closedir(d);
}
static void cut_sync(void) {
    step();
    if (g_synced >= 0) sync_all(g_dest);
    step();
}
static ssize_t cut_pread(int fd, void *buf, size_t n, off_t off) {
    step();
    return pread(fd, buf, n, off);
}

/* The power went: every file under `dir` that was not on the drive in its last state has its length but
 * not its bytes (how 1), or half its length (how 2). Of the journal, what is behind the last write. */
static void lose_the_cache(const char *dir, const synced_t *s, size_t n, int how) {
    DIR *d = opendir(dir);
    struct dirent *e;
    char p[1400];
    while (d && (e = readdir(d)) != NULL) {
        struct stat st;
        size_t i;
        off_t good = 0;
        int whole = 0, fd;
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
        snprintf(p, sizeof p, "%s/%s", dir, e->d_name);
        if (lstat(p, &st) != 0) continue;
        if (S_ISDIR(st.st_mode)) {
            lose_the_cache(p, s, n, how);
            continue;
        }
        for (i = 0; i < n; i++) {
            if (s[i].ino != st.st_ino) continue;
            whole = s[i].size == st.st_size && same_time(s[i].at, st.st_mtim);
            if (!strcmp(e->d_name, AD_JOURNAL)) good = s[i].size;
        }
        if (whole || good >= st.st_size) continue;
        fd = open(p, O_WRONLY);
        CHECK(fd >= 0);
        if (how == 1) {
            for (; good < st.st_size; good++) CHECK(pwrite(fd, "\xA5", 1, good) == 1);
        } else {
            CHECK(ftruncate(fd, good + (st.st_size - good) / 2) == 0);
        }
        close(fd);
    }
    if (d) closedir(d);
}

/* The dump in a child that ends at step `cut`; how: see lose_the_cache (0: only the helper died). 1 when
 * it was cut off, 0 when it came to its end first. */
static int run_cut(const app_dump_args_t *a, int cut, int how) {
    char log[700];
    synced_t *s;
    struct stat st;
    int status = 0, fd;
    pid_t pid;
    size_t n;
    path_of(log, sizeof log, "synced");
    snprintf(g_dest, sizeof g_dest, "%s", a->dest);
    (void)unlink(log);
    /* What an earlier try left on the drive is on it. */
    g_synced = open(log, O_WRONLY | O_CREAT | O_APPEND, 0644);
    sync_all(a->dest);
    fflush(stdout);
    if ((pid = fork()) == 0) {
        app_dump_result_t r;
        prog_t p;
        app_dump_hooks_t h = hooks(&p);
        g_step = 0;
        g_cut = cut;
        ad_fsync = cut_fsync;
        ad_sync = cut_sync;
        ad_pread = cut_pread;
        status = app_dump_run(a, &h, &r);
        /* dump_exists: cut off before, but after the last mark had gone. */
        _exit(status == APP_DUMP_OK || status == APP_DUMP_E_EXISTS ? 0 : 1);
    }
    close(g_synced);
    g_synced = -1;
    CHECK(pid > 0 && waitpid(pid, &status, 0) == pid && WIFEXITED(status));
    if (WEXITSTATUS(status) == 0) return 0;
    CHECK(WEXITSTATUS(status) == 42);
    if (!how) return 1;
    fd = open(log, O_RDONLY);
    CHECK(fd >= 0 && fstat(fd, &st) == 0);
    s = malloc((size_t)st.st_size + 1);
    n = (size_t)st.st_size / sizeof *s;
    CHECK(read(fd, s, (size_t)st.st_size) == st.st_size);
    close(fd);
    lose_the_cache(a->dest, s, n, how);
    free(s);
    return 1;
}

static int find_name(const char *dir, const char *name) {
    DIR *d = opendir(dir);
    struct dirent *e;
    char p[1400];
    int n = 0;
    while (d && (e = readdir(d)) != NULL) {
        struct stat st;
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
        n += !strncmp(e->d_name, name, strlen(name));
        snprintf(p, sizeof p, "%s/%s", dir, e->d_name);
        if (lstat(p, &st) == 0 && S_ISDIR(st.st_mode)) n += find_name(p, name);
    }
    if (d) closedir(d);
    return n;
}

/* dump-info.json without the dump's folder and the time. */
static void info_of(const char *dest, const char *folder, char *out, size_t cap) {
    char rel[256], buf[16384], *files, *fin;
    snprintf(rel, sizeof rel, "%s/%s/dump-info.json", dest, folder);
    out[0] = '\0';
    if (get(rel, buf, sizeof buf) <= 0) return;
    if (!(files = strstr(buf, "\"files\":")) || !(fin = strstr(buf, ",\"finished\":"))) return;
    *fin = '\0';
    snprintf(out, cap, "%s", files);
}

/* `dest` is what the dump in one go made in `ref`, with nothing of the way there left. */
static int g_any_info; /* an add-on that was finished before is not named again in dump-info.json */
static int same_dump(const char *ref, const char *dest, const char *folder) {
    char a[700], b[700], ia[8192], ib[8192];
    int ok = 1;
    path_of(a, sizeof a, ref);
    path_of(b, sizeof b, dest);
    info_of(ref, folder, ia, sizeof ia);
    info_of(dest, folder, ib, sizeof ib);
    if (!same_tree(a, b, 0)) ok = 0;
    if (!ia[0] || !ib[0] || (!g_any_info && strcmp(ia, ib) != 0)) {
        printf("  dump-info.json: %s\n  in one go:      %s\n", ib, ia);
        ok = 0;
    }
    if (find_name(b, "dump-incomplete.txt") || find_name(b, AD_JOURNAL)) {
        printf("  a mark or a journal is left\n");
        ok = 0;
    }
    return ok;
}

static int go_absent(const char *path, uint64_t size) {
    const char *name = strrchr(path, '/');
    return size > 0 && name && !strcmp(name, "/gone.dat");
}

static void fake_platform(void) {
    app_dump_platform.fw_version = fake_fw;
    app_dump_platform.decrypt_supported = fake_supported;
    app_dump_platform.decrypt_self = fake_decrypt;
}

/* Every step of a dump as the moment the PS5 switches off, and a second time while it goes on: the next
 * try ends with the very files of a dump in one go. */
static void check_cuts(const char *id, int decrypt, int fself, uint64_t small, uint64_t batch) {
    const uint64_t keep_small = ad_jn_small, keep_batch = ad_jn_batch_bytes;
    char folder[32], full[700];
    app_dump_args_t a = args(id, "goref", decrypt, fself, 1);
    app_dump_result_t r;
    prog_t p;
    app_dump_hooks_t h = hooks(&p);
    int how, cut, twice, went = 0, over = 0;
    snprintf(folder, sizeof folder, "%s%s", id, app_dump_is_ps4(id) ? "" : "-app");
    path_of(full, sizeof full, "goref");
    rm_rf(full);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK && p.files == p.total_files && p.bytes == p.total_bytes);
    path_of(full, sizeof full, "gocut");
    ad_jn_small = small;
    ad_jn_batch_bytes = batch;
    for (how = 0; how < 3; how++) {
        for (cut = 1;; cut += how ? 1 : 3) { /* nothing is lost when only the helper died */
            int rc, was = fails;
            rm_rf(full);
            a = args(id, "gocut", decrypt, fself, 1);
            if (!run_cut(&a, cut, how)) break;
            /* Off again a little later, and this time with less or more behind it. */
            for (twice = 0; twice < cut % 3; twice++) (void)run_cut(&a, 5 + cut * 7 % 41, how);
            h = hooks(&p);
            rc = app_dump_run(&a, &h, &r);
            if (rc == APP_DUMP_E_EXISTS) {
                over++; /* the last mark was gone: it was finished */
            } else {
                CHECK(rc == APP_DUMP_OK);
                CHECK(p.files == p.total_files && p.bytes == p.total_bytes);
                went += p.first_bytes > 0;
            }
            CHECK(same_dump("goref", "gocut", folder));
            if (fails != was) {
                printf("  %s decrypt %d fself %d small %d: cut at step %d, cache %d\n", id, decrypt, fself, (int)small,
                       cut, how);
                goto out;
            }
        }
        CHECK(cut > 20);
    }
    CHECK(went > 20 && over > 0);
out:
    ad_jn_small = keep_small;
    ad_jn_batch_bytes = keep_batch;
}

static void test_goes_on_after_every_cut(void) {
    app_dump_platform_t keep = app_dump_platform;
    int (*real)(const char *, uint64_t) = app_dump_absent;
    make_go_console();
    fake_platform();
    check_cuts(GO_ID, 0, 0, 1000, 1); /* each file of 1000 bytes or more written down at once */
    app_dump_absent = go_absent;
    check_cuts(GO_ID, 0, 0, 1000, 9000); /* a few at a time, and a file that is not on the console */
    check_cuts(GO_ID, 1, 0, 1000, 1);
    check_cuts(GO_ID, 1, 1, 1, 1); /* every file written down */
    app_dump_absent = real;
    check_cuts(GO4_ID, 1, 0, 1, 1);
    check_cuts("CUSA05556", 1, 0, 1, 1);
    check_cuts("CUSA05556", 0, 0, 1, 1);
    app_dump_platform = keep;
}

/* When a file was written last: whether it was kept. */
static struct timespec mtime_of(const char *rel) {
    char p[1024];
    struct stat st;
    path_of(p, sizeof p, rel);
    memset(&st, 0, sizeof st);
    CHECK(lstat(p, &st) == 0);
    return st.st_mtim;
}

static void set_mtime(const char *rel, time_t t) {
    char p[1024];
    struct timespec ts[2] = {{t, 0}, {t, 0}};
    path_of(p, sizeof p, rel);
    CHECK(utimensat(AT_FDCWD, p, ts, 0) == 0);
}

/* Stopped by the user in the middle, then again: what arrived is not copied a second time, the bar
 * begins at it, and the rest comes. */
static void test_stopped_goes_on(void) {
    static const char *const names[] = {"data/a.dat",  "data/b.dat",    "data/deep/c.dat", "data/level.bin",
                                        "movie.mp4",   "data/tiny.txt", "data/deep/gone.dat"};
    const uint64_t keep_small = ad_jn_small;
    app_dump_args_t a = args(GO_ID, "goref", 0, 0, 1);
    app_dump_result_t r;
    prog_t p;
    app_dump_hooks_t h = hooks(&p);
    struct stat st;
    unsigned i, had = 0, kept = 0;
    char full[700];
    ad_jn_small = 1000;
    path_of(full, sizeof full, "goref");
    rm_rf(full);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK);
    a = args(GO_ID, "gostop", 0, 0, 1);
    h = hooks(&p);
    p.cancel_after_files = 9;
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_E_CANCELLED);
    CHECK(exists("gostop/" GO_ID "-app/dump-incomplete.txt") && exists("gostop/" GO_ID "-app/" AD_JOURNAL));
    for (i = 0; i < sizeof names / sizeof *names; i++) {
        char rel[256];
        snprintf(rel, sizeof rel, "gostop/" GO_ID "-app/%s", names[i]);
        if (!exists(rel)) continue;
        set_mtime(rel, 1000000);
        had++;
    }
    h = hooks(&p);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK);
    CHECK(p.files == p.total_files && p.bytes == p.total_bytes && p.first_bytes < p.total_bytes);
    for (i = 0; i < sizeof names / sizeof *names; i++) {
        char rel[256];
        snprintf(rel, sizeof rel, "gostop/" GO_ID "-app/%s", names[i]);
        path_of(full, sizeof full, rel);
        kept += lstat(full, &st) == 0 && st.st_mtim.tv_sec == 1000000;
    }
    /* Which files had arrived is up to the order the drive lists them in; one can have been begun. */
    CHECK(had >= 2 && kept + 1 >= had);
    CHECK(same_dump("goref", "gostop", GO_ID "-app"));
    ad_jn_small = keep_small;
}

/* With the limits of the console: a file of several MB is kept by the journal, a small one because it is
 * the game's, a small one that differs is copied again, and so is a big one the journal does not name. */
static void test_big_files_go_on(void) {
    app_dump_args_t a = args(GO_ID, "goref", 0, 0, 1);
    app_dump_result_t r;
    prog_t p;
    app_dump_hooks_t h;
    struct timespec one, two, tiny;
    char full[700];
    put_n(GO_APP "big/one.dat", "one", 3 * 1024 * 1024 + 1);
    put_n(GO_APP "big/two.dat", "two", 2 * 1024 * 1024);
    path_of(full, sizeof full, "goref");
    rm_rf(full);
    h = hooks(&p);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK);
    a = args(GO_ID, "gobig", 0, 0, 1);
    h = hooks(&p);
    p.cancel_after_files = 15; /* all of the title: stopped before the end of it */
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_E_CANCELLED);
    CHECK(exists("gobig/" GO_ID "-app/big/one.dat") && exists("gobig/" GO_ID "-app/big/two.dat") &&
          exists("gobig/" GO_ID "-app/data/tiny.txt") && exists("gobig/" GO_ID "-app/data/a.dat"));
    one = mtime_of("gobig/" GO_ID "-app/big/one.dat");
    tiny = mtime_of("gobig/" GO_ID "-app/data/tiny.txt");
    put_n("gobig/" GO_ID "-app/data/a.dat", "not the game's", 3000);
    put_n("gobig/" GO_ID "-app/big/two.dat", "half", 1024 * 1024);
    two = mtime_of("gobig/" GO_ID "-app/big/two.dat");
    h = hooks(&p);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK);
    CHECK(same_time(one, mtime_of("gobig/" GO_ID "-app/big/one.dat")));
    CHECK(same_time(tiny, mtime_of("gobig/" GO_ID "-app/data/tiny.txt")));
    CHECK(!same_time(two, mtime_of("gobig/" GO_ID "-app/big/two.dat")));
    CHECK(same_dump("goref", "gobig", GO_ID "-app"));

    /* A journal that was tampered with, or cut in a line, is believed up to its last good batch. */
    path_of(full, sizeof full, "gobig");
    rm_rf(full);
    h = hooks(&p);
    p.cancel_after_files = 15;
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_E_CANCELLED);
    {
        char buf[4096];
        long n = get("gobig/" GO_ID "-app/" AD_JOURNAL, buf, sizeof buf);
        char *f = n > 0 ? strstr(buf, "\nF 0 ") : NULL;
        CHECK(f != NULL);
        if (f) f[5] = f[5] == '9' ? '8' : '9';
        put("gobig/" GO_ID "-app/" AD_JOURNAL, buf, (size_t)n);
    }
    one = mtime_of("gobig/" GO_ID "-app/big/one.dat");
    h = hooks(&p);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK);
    CHECK(!same_time(one, mtime_of("gobig/" GO_ID "-app/big/one.dat")));
    CHECK(same_dump("goref", "gobig", GO_ID "-app"));

    /* The drive said it had the last file, and lost the end of it with the power. */
    path_of(full, sizeof full, "gobig");
    rm_rf(full);
    h = hooks(&p);
    p.cancel_after_files = 15;
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_E_CANCELLED);
    path_of(full, sizeof full, "gobig/" GO_ID "-app/big/one.dat");
    {
        int fd = open(full, O_WRONLY);
        CHECK(fd >= 0 && pwrite(fd, "lost", 4, 3 * 1024 * 1024 - 3) == 4);
        close(fd);
    }
    h = hooks(&p);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK);
    CHECK(same_dump("goref", "gobig", GO_ID "-app"));
    path_of(full, sizeof full, GO_APP "big");
    rm_rf(full);
}

/* A cut-off dump with a file in it that no dump would make. */
static void half_a_dump(const char *dest, int decrypt, int dlc) {
    app_dump_args_t a = args(GO_ID, dest, decrypt, 0, dlc);
    app_dump_result_t r;
    prog_t p;
    app_dump_hooks_t h;
    char rel[256], full[700];
    path_of(full, sizeof full, dest);
    rm_rf(full);
    h = hooks(&p);
    p.cancel_after_files = 9;
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_E_CANCELLED);
    snprintf(rel, sizeof rel, "%s/" GO_ID "-app/old/stale.dat", dest);
    put_str(rel, "of the version before");
}

static void check_starts_over(const char *what, int decrypt, int dlc) {
    app_dump_args_t a = args(GO_ID, "goover", decrypt, 0, dlc), b = args(GO_ID, "goref", decrypt, 0, dlc);
    app_dump_result_t r;
    prog_t p;
    app_dump_hooks_t h = hooks(&p);
    char full[700];
    int was = fails;
    path_of(full, sizeof full, "goref");
    rm_rf(full);
    CHECK(app_dump_run(&b, &h, &r) == APP_DUMP_OK);
    h = hooks(&p);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK);
    CHECK(!exists("goover/" GO_ID "-app/old") && p.files == p.total_files && p.bytes == p.total_bytes);
    CHECK(same_dump("goref", "goover", GO_ID "-app"));
    if (fails != was) printf("  %s\n", what);
}

static void test_changed_starts_over(void) {
    const uint64_t keep_small = ad_jn_small;
    app_dump_platform_t keep = app_dump_platform;
    char full[700];
    fake_platform();
    ad_jn_small = 1000;
    /* What stays the same goes on: the file no dump would make is still there. */
    half_a_dump("goover", 0, 1);
    {
        app_dump_args_t a = args(GO_ID, "goover", 0, 0, 1);
        app_dump_result_t r;
        prog_t p;
        app_dump_hooks_t h = hooks(&p);
        CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK && exists("goover/" GO_ID "-app/old/stale.dat"));
    }
    half_a_dump("goover", 0, 1);
    set_mtime(GO_APP "movie.mp4", 1234567);
    check_starts_over("another date", 0, 1);
    half_a_dump("goover", 0, 1);
    put_n(GO_APP "movie.mp4", "M", 7001);
    set_mtime(GO_APP "movie.mp4", 1234567);
    check_starts_over("another size", 0, 1);
    half_a_dump("goover", 0, 1);
    set_mtime(GO_APP "sce_sys/param.json", 1234567);
    half_a_dump("goover", 0, 1);
    put_str(GO_APP "sce_sys/param.json", "{\"contentVersion\":\"01.000.001\"}");
    set_mtime(GO_APP "sce_sys/param.json", 1234567);
    check_starts_over("another version", 0, 1);
    half_a_dump("goover", 0, 1);
    check_starts_over("decrypted now", 1, 1);
    half_a_dump("goover", 1, 1);
    check_starts_over("not decrypted now", 0, 1);
    half_a_dump("goover", 0, 1);
    check_starts_over("without add-ons now", 0, 0);
    half_a_dump("goover", 0, 0);
    check_starts_over("with add-ons now", 0, 1);
    /* One of a helper from before the journal: nothing says what arrived. */
    half_a_dump("goover", 0, 1);
    path_of(full, sizeof full, "goover/" GO_ID "-app/" AD_JOURNAL);
    CHECK(unlink(full) == 0);
    check_starts_over("no journal", 0, 1);
    /* The PS5 went off while the new journal took the place of the last one: only the new one is there,
     * under its first name. */
    half_a_dump("goover", 0, 1);
    {
        app_dump_args_t a = args(GO_ID, "goover", 0, 0, 1);
        app_dump_result_t r;
        prog_t p;
        app_dump_hooks_t h = hooks(&p);
        char part[700];
        path_of(part, sizeof part, "goover/" GO_ID "-app/" AD_JOURNAL_NEW);
        CHECK(rename(full, part) == 0);
        CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK && exists("goover/" GO_ID "-app/old/stale.dat"));
        path_of(part, sizeof part, "goover");
        CHECK(!find_name(part, AD_JOURNAL));
    }
    ad_jn_small = keep_small;
    app_dump_platform = keep;
}

/* A dump that is finished, or is not ours, is refused and stays as it is, whatever changed since. */
static void test_finished_is_left_alone(void) {
    const uint64_t keep_small = ad_jn_small, keep_batch = ad_jn_batch_bytes;
    app_dump_args_t a = args(GO_ID, "gofin", 0, 0, 1);
    app_dump_result_t r;
    prog_t p;
    app_dump_hooks_t h = hooks(&p);
    struct timespec info, movie;
    char buf[256], full[700];
    int cut;
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK);
    put_str("gofin/" GO_ID "-app/eboot.bin", "patched by the user");
    info = mtime_of("gofin/" GO_ID "-app/dump-info.json");
    set_mtime(GO_APP "movie.mp4", 7654321);
    h = hooks(&p);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_E_EXISTS && !p.adds && !p.total_files);
    CHECK(get("gofin/" GO_ID "-app/eboot.bin", buf, sizeof buf) > 0 && !strcmp(buf, "patched by the user"));
    CHECK(same_time(info, mtime_of("gofin/" GO_ID "-app/dump-info.json")));

    /* A folder without our mark, and a file of that name. */
    put_str("gonot/" GO_ID "-app/eboot.bin", "of another tool");
    a = args(GO_ID, "gonot", 0, 0, 1);
    h = hooks(&p);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_E_EXISTS && exists("gonot/" GO_ID "-app/eboot.bin"));
    put_str("gofile/" GO_ID "-app", "a file");
    a = args(GO_ID, "gofile", 0, 0, 1);
    h = hooks(&p);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_E_EXISTS && exists("gofile/" GO_ID "-app"));

    /* The title is finished and an add-on was cut off: only the add-ons go on, the title is not
     * touched; and with another build of the game nothing is. */
    ad_jn_small = 1000;
    ad_jn_batch_bytes = 1;
    a = args(GO_ID, "goadd", 0, 0, 1);
    for (cut = 1;; cut++) {
        path_of(full, sizeof full, "goadd");
        rm_rf(full);
        if (!run_cut(&a, cut, 1)) {
            CHECK(!"the title was finished before its add-ons");
            break;
        }
        if (exists("goadd/" GO_ID "-app") && !exists("goadd/" GO_ID "-app/dump-incomplete.txt") &&
            exists("goadd/" GO_ID "-app/dump-info.json"))
            break;
    }
    movie = mtime_of("goadd/" GO_ID "-app/movie.mp4");
    put_str("goadd/" GO_ID "-app/eboot.bin", "patched by the user");
    set_mtime(GO_APP "movie.mp4", 7654322);
    h = hooks(&p);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_E_EXISTS && !p.adds);
    CHECK(exists("goadd/" GO_ID "-app/data/a.dat"));
    set_mtime(GO_APP "movie.mp4", 7654321);
    h = hooks(&p);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK && r.dlc_count == 2);
    CHECK(p.files == p.total_files && p.bytes == p.total_bytes && p.first_bytes > 20000);
    CHECK(same_time(movie, mtime_of("goadd/" GO_ID "-app/movie.mp4")));
    CHECK(get("goadd/" GO_ID "-app/eboot.bin", buf, sizeof buf) > 0 && !strcmp(buf, "patched by the user"));
    CHECK(exists("goadd/" GO_DLC1 "/one.dat") && exists("goadd/" GO_DLC2 "/two.dat"));
    path_of(full, sizeof full, "goadd");
    CHECK(!find_name(full, AD_JOURNAL) && !find_name(full, "dump-incomplete.txt"));
    ad_jn_small = keep_small;
    ad_jn_batch_bytes = keep_batch;
}

static void sparse(const char *rel, uint64_t size) {
    char p[1024];
    put(rel, "", 0);
    path_of(p, sizeof p, rel);
    CHECK(truncate(p, (off_t)size) == 0);
}

static int stop_now(void *a) { return ((prog_t *)a)->total_files != 0; }

/* The room asked for is what is still missing: two files of 60 % of the free space each do not fit,
 * but the second one does once the first is there. (Files with nothing in them: they take no room.) */
static void test_room_for_the_rest(void) {
    app_dump_args_t a = args("PPSA06666", "goroom", 0, 0, 0);
    app_dump_result_t r;
    prog_t p;
    app_dump_hooks_t h = hooks(&p);
    struct statvfs sv;
    uint64_t part;
    CHECK(statvfs(g_tmp, &sv) == 0);
    part = (uint64_t)sv.f_bavail * sv.f_frsize / 10 * 6;
    sparse("root/mnt/sandbox/pfsmnt/PPSA06666-app0/1.dat", part);
    sparse("root/mnt/sandbox/pfsmnt/PPSA06666-app0/2.dat", part);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_E_NO_SPACE && !exists("goroom/PPSA06666-app"));
    put_str("goroom/PPSA06666-app/dump-incomplete.txt", "cut off");
    sparse("goroom/PPSA06666-app/1.dat", part);
    h = hooks(&p);
    h.cancelled = stop_now;
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_E_CANCELLED && p.total_bytes == 2 * part);
}

static int g_eio_after;
static int late_eio(int fd) { /* the marks and the journal's start are taken, the files are not */
    if (g_eio_after-- > 0) return fsync(fd);
    errno = EIO;
    return -1;
}
static int no_fsync(int fd) {
    (void)fd;
    errno = EINVAL;
    return -1;
}

/* A drive that says it lost what was copied ends the dump; one that has no fsync does not, and then
 * nothing is written down as whole. */
static void lock_folder(void) { CHECK(chmod(g_dest, 0555) == 0); }

/* The mark that could not be taken away: the journal stays with it, so the next try finishes the dump
 * where the mark alone would have it emptied. */
static void test_mark_that_stays(void) {
    app_dump_args_t a = args(GO_ID, "gomark", 0, 0, 0);
    app_dump_result_t r;
    prog_t p;
    app_dump_hooks_t h = hooks(&p);
    struct timespec movie;
    if (geteuid() == 0) return; /* root may write there anyway */
    path_of(g_dest, sizeof g_dest, "gomark/" GO_ID "-app");
    ad_sync = lock_folder;
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK);
    ad_sync = no_sync;
    CHECK(chmod(g_dest, 0755) == 0);
    CHECK(exists("gomark/" GO_ID "-app/dump-incomplete.txt") && exists("gomark/" GO_ID "-app/" AD_JOURNAL));
    movie = mtime_of("gomark/" GO_ID "-app/movie.mp4");
    h = hooks(&p);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK && p.files == p.total_files && p.bytes == p.total_bytes);
    CHECK(same_time(movie, mtime_of("gomark/" GO_ID "-app/movie.mp4")));
    CHECK(!find_name(g_dest, AD_JOURNAL) && !find_name(g_dest, "dump-incomplete.txt"));
}

/* An unfinished dump that was added to the home screen and runs is not dumped: it can be the very
 * folder that would be emptied. */
static void test_unfinished_source(void) {
    app_dump_args_t a = args(GO_ID, "gosrc", 0, 0, 1);
    app_dump_result_t r;
    prog_t p;
    app_dump_hooks_t h = hooks(&p);
    char full[700];
    put_str(GO_APP "dump-incomplete.txt", "x");
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_E_IO && strstr(r.cause, "did not finish") && !exists("gosrc"));
    path_of(full, sizeof full, GO_APP "dump-incomplete.txt");
    CHECK(unlink(full) == 0);
}

static void test_drive_that_refuses(void) {
    const uint64_t keep_small = ad_jn_small;
    app_dump_args_t a = args(GO_ID, "goeio", 0, 0, 1);
    app_dump_result_t r;
    prog_t p;
    app_dump_hooks_t h = hooks(&p);
    ad_jn_small = 1000;
    ad_fsync = no_fsync;
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK);
    CHECK(!find_name(r.path, AD_JOURNAL) && !find_name(r.path, "dump-incomplete.txt"));
    a = args(GO_ID, "goeio2", 0, 0, 1);
    h = hooks(&p);
    g_eio_after = 2;
    ad_fsync = late_eio;
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_E_IO && strstr(r.cause, "dump_io_failed"));
    CHECK(exists("goeio2/" GO_ID "-app/dump-incomplete.txt"));
    ad_fsync = fsync;
    h = hooks(&p);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK);
    ad_jn_small = keep_small;
}

static void test_gpu_decrypt_firmware_and_headers(void) {
    unsigned char h[64] = {0};
    for (unsigned fw = 0x1000; fw <= 0x1500; fw++) {
        int want = fw == 0x1400 || fw == 0x1410 || fw == 0x1420 || fw == 0x1422 ||
                   fw == 0x1423 || fw == 0x1440;
        CHECK(gpudec_firmware(fw) == want);
    }
    CHECK(gpudec_proven(0x1400) && gpudec_proven(0x1410) && !gpudec_proven(0x1420));
    h[0] = 0x4f;
    h[1] = 0x15;
    h[2] = 0x3d;
    h[3] = 0x1d;
    h[24] = 2;
    CHECK(gpudec_self_magic(h, sizeof h));
    CHECK(gpudec_still_encrypted(h, sizeof h)); /* two segment headers do not fit */
    h[24] = 1;
    h[32] = 2;
    CHECK(gpudec_still_encrypted(h, sizeof h));
    h[32] = 0;
    CHECK(!gpudec_still_encrypted(h, sizeof h));
    h[0] = 'E';
    CHECK(!gpudec_self_magic(h, sizeof h));
    CHECK(!gpudec_still_encrypted(h, sizeof h));
}

/* The companion as the dump sees it: it closes the game, so by then the add-ons have to be whole, and the
 * title still has to say that it is not. */
static int gpu_fails, gpu_runs;
static int fake_gpu(const app_dump_hooks_t *h, const char *app_dir, const char *dump, const char *patch_dir,
                    gpudec_result_t *res) {
    static const char *const selfs[] = {"eboot.bin", "sce_module/core.prx", "sce_module/libc.prx"};
    static const char *const dlcs[] = {GO_DLC1, GO_DLC2};
    char src[700], dst[700], rel[256], mark[800];
    struct stat st;
    unsigned i;
    gpu_runs++;
    CHECK(h && !strcmp(app_dir, GO_ID "-app0") && !patch_dir[0]);
    snprintf(mark, sizeof mark, "%s/dump-incomplete.txt", dump);
    CHECK(lstat(mark, &st) == 0);
    for (i = 0; i < 2; i++) {
        snprintf(mark, sizeof mark, "%s/../%s", dump, dlcs[i]);
        CHECK(lstat(mark, &st) == 0);
        snprintf(mark, sizeof mark, "%s/../%s/dump-incomplete.txt", dump, dlcs[i]);
        CHECK(lstat(mark, &st) != 0);
    }
    for (i = 0; i < 3; i++) {
        FILE *f;
        snprintf(rel, sizeof rel, GO_APP "%s", selfs[i]);
        path_of(src, sizeof src, rel);
        snprintf(dst, sizeof dst, "%s/%s", dump, selfs[i]);
        CHECK(lstat(src, &st) == 0 && access(dst, F_OK) == 0);
        step();
        res->files++;
        if (gpu_fails && i == 2) break;
        if ((f = fopen(dst, "w")) != NULL) {
            fprintf(f, "ELF of %s", selfs[i]);
            fclose(f);
        }
        res->good++;
    }
    res->encrypted = res->files - gpudec_placed(res);
    return 0;
}

static void test_gpu_decrypts_last(void) {
    app_dump_platform_t keep = app_dump_platform;
    app_dump_result_t r;
    prog_t p;
    app_dump_hooks_t h = hooks(&p);
    app_dump_args_t a = args(GO_ID, "gofail", 1, 0, 1);
    char b[64];
    app_dump_platform.decrypt_supported = NULL;
    gpudec_host_run = fake_gpu;
    /* One is left encrypted: the title is not finished, its add-ons are, and the next try goes on. */
    gpu_fails = 1;
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_E_IO && strstr(r.cause, "dump_decrypt_incomplete"));
    CHECK(exists("gofail/" GO_ID "-app/dump-incomplete.txt") && exists("gofail/" GO_ID "-app/" AD_JOURNAL));
    CHECK(exists("gofail/" GO_DLC2) && !exists("gofail/" GO_DLC2 "/dump-incomplete.txt"));
    gpu_fails = 0;
    h = hooks(&p);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK && p.first_bytes > 0 && r.decrypted == 3 && !r.decrypt_failed);
    CHECK(get("gofail/" GO_ID "-app/eboot.bin", b, sizeof b) == 16 && !strcmp(b, "ELF of eboot.bin"));
    CHECK(!exists("gofail/" GO_ID "-app/dump-incomplete.txt"));
    /* A finished one is left alone. */
    gpu_runs = 0;
    h = hooks(&p);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_E_EXISTS && gpu_runs == 0);
    /* The engine copies the game itself then: it has to stay open. */
    a = args(GO_ID, "golite", 1, 0, 0);
    a.lite = 1;
    h = hooks(&p);
    CHECK(app_dump_run(&a, &h, &r) == APP_DUMP_OK && gpu_runs == 0 && r.decrypt_skipped[0]);
    /* The PS5 goes off at any step. */
    g_any_info = 1;
    check_cuts(GO_ID, 1, 0, 1000, 1);
    g_any_info = 0;
    gpudec_host_run = NULL;
    app_dump_platform = keep;
}

int main(void) {
    char root[600];
    const char *tmp = getenv("TMPDIR"); /* /tmp can be a small RAM disk */
    snprintf(g_tmp, sizeof g_tmp, "%s/ps5upload-app-dump-selftest-%d", tmp && *tmp && strlen(tmp) < 64 ? tmp : "/tmp",
             (int)getpid());
    rm_rf(g_tmp);
    if (ad_mkdirs(g_tmp) != 0) {
        printf("mkdir %s failed\n", g_tmp);
        return 2;
    }
    snprintf(root, sizeof root, "%s/root", g_tmp);
    app_dump_root = root;
    ad_sync = no_sync; /* sync(2) waits for every drive of this computer */
    make_ps5_console();

    test_args();
    test_not_running();
    test_ps5_dump();
    test_marked_while_it_runs();
    test_cancel();
    test_many_add_ons();
    test_decrypt();
    test_lite();
    test_missing();
    test_missing_with_patch();
    test_missing_found_late();
    test_elf2fself();
    test_ps4_dump();
    test_ps4_dump_with_patch();
    test_goes_on_after_every_cut();
    test_stopped_goes_on();
    test_big_files_go_on();
    test_changed_starts_over();
    test_finished_is_left_alone();
    test_room_for_the_rest();
    test_drive_that_refuses();
    test_mark_that_stays();
    test_unfinished_source();
    test_gpu_decrypt_firmware_and_headers();
    test_gpu_decrypts_last();

    if (!fails) rm_rf(g_tmp);
    else printf("left %s for a look\n", g_tmp);
    printf("%s: %d failure(s)\n", fails ? "FAIL" : "ok", fails);
    return fails ? 1 : 0;
}
