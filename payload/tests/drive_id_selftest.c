/* Host test for drive_id.h (#1161): which mounts get a drive id, and the id read from an exFAT /
 * FAT boot sector or a UFS2 superblock. A drive that can't be told apart must get no id at all, so
 * the app shows its path and never another drive's name. */
#include <stdio.h>
#include <string.h>

#include "drive_id.h"

static int fails;
#define CHECK(cond)                                                 \
    do {                                                            \
        if (!(cond)) {                                              \
            printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
            fails++;                                                \
        }                                                           \
    } while (0)

static void put32(unsigned char *b, size_t at, unsigned v) {
    b[at] = (unsigned char)v;
    b[at + 1] = (unsigned char)(v >> 8);
    b[at + 2] = (unsigned char)(v >> 16);
    b[at + 3] = (unsigned char)(v >> 24);
}

static void put64(unsigned char *b, size_t at, unsigned long long v) {
    put32(b, at, (unsigned)(v & 0xffffffffu));
    put32(b, at + 4, (unsigned)(v >> 32));
}

static void exfat_sector(unsigned char *b, unsigned serial, unsigned long long sectors) {
    memset(b, 0, 512);
    b[0] = 0xEB;
    b[1] = 0x76;
    b[2] = 0x90;
    memcpy(b + 3, "EXFAT   ", 8);
    put64(b, 72, sectors);
    put32(b, 100, serial);
    b[510] = 0x55;
    b[511] = 0xAA;
}

static void read_kind(void) {
    CHECK(drive_id_read_kind("/mnt/usb0", "exfatfs", "/dev/da1p2") == DRIVE_ID_READ_BOOT);
    CHECK(drive_id_read_kind("/mnt/usb12", "msdosfs", "/dev/da2s1") == DRIVE_ID_READ_BOOT);
    CHECK(drive_id_read_kind("/mnt/ext1", "ufs", "/dev/nvme1") == DRIVE_ID_READ_UFS);
    CHECK(drive_id_read_kind("/mnt/ext0", "ufs", "/dev/da1x4.crypt") == DRIVE_ID_READ_UFS);
    /* Internal storage, images, views and odd paths: no read. */
    CHECK(drive_id_read_kind("/data", "nullfs", "/user") == DRIVE_ID_READ_NONE);
    CHECK(drive_id_read_kind("/data", "ufs", "/dev/ssd0.user") == DRIVE_ID_READ_NONE);
    CHECK(drive_id_read_kind("/mnt/usb0", "exfatfs", "/dev/lvd2") == DRIVE_ID_READ_NONE);
    CHECK(drive_id_read_kind("/mnt/usb0", "exfatfs", "/dev/md0") == DRIVE_ID_READ_NONE);
    CHECK(drive_id_read_kind("/mnt/usb0", "nullfs", "/mnt/usb1") == DRIVE_ID_READ_NONE);
    CHECK(drive_id_read_kind("/mnt/usb0", "exfatfs", "/dev/") == DRIVE_ID_READ_NONE);
    CHECK(drive_id_read_kind("/mnt/usb0", "exfatfs", "/dev/../etc/x") == DRIVE_ID_READ_NONE);
    CHECK(drive_id_read_kind("/mnt/usb0", "tmpfs", "/dev/da1") == DRIVE_ID_READ_NONE);
    CHECK(drive_id_read_kind("/mnt/usb", "exfatfs", "/dev/da1p2") == DRIVE_ID_READ_NONE);
    CHECK(drive_id_read_kind("/mnt/usb0/x", "exfatfs", "/dev/da1p2") == DRIVE_ID_READ_NONE);
    CHECK(drive_id_read_kind("/mnt/external", "ufs", "/dev/da1") == DRIVE_ID_READ_NONE);
    CHECK(drive_id_read_kind("/mnt/ps5upload/x", "exfatfs", "/dev/lvd0") == DRIVE_ID_READ_NONE);
    CHECK(drive_id_read_kind(NULL, "ufs", "/dev/da1") == DRIVE_ID_READ_NONE);
    /* The M.2's bfs (measured on a Pro, FW 13.60): disk serial and marker only. */
    CHECK(drive_id_read_kind("/mnt/ext1", "bfs", "/dev/ssd1.user") == DRIVE_ID_READ_OTHER);
    CHECK(drive_id_read_kind("/mnt/usb0", "nullfs", "/dev/da1p1") == DRIVE_ID_READ_NONE);
}

static void exfat(void) {
    unsigned char b[4096];
    char id[DRIVE_ID_MAX];
    exfat_sector(b, 0x1234ABCDu, 0x3A38B000ull);
    CHECK(drive_id_from_boot(b, sizeof b, id, sizeof id) == 0);
    CHECK(strcmp(id, "exfat-1234abcd-3a38b000") == 0);
    /* Same serial, other size: another id. */
    {
        char other[DRIVE_ID_MAX];
        exfat_sector(b, 0x1234ABCDu, 0x3A38A000ull);
        CHECK(drive_id_from_boot(b, sizeof b, other, sizeof other) == 0);
        CHECK(strcmp(id, other) != 0);
    }
    /* No serial, no signature, short read, small buffer: no id. */
    exfat_sector(b, 0, 0x1000);
    CHECK(drive_id_from_boot(b, sizeof b, id, sizeof id) == -1 && id[0] == '\0');
    exfat_sector(b, 0x1u, 0x1000);
    b[511] = 0;
    CHECK(drive_id_from_boot(b, sizeof b, id, sizeof id) == -1);
    exfat_sector(b, 0x1u, 0x1000);
    CHECK(drive_id_from_boot(b, 511, id, sizeof id) == -1);
    CHECK(drive_id_from_boot(b, sizeof b, id, 8) == -1 && id[0] == '\0');
    CHECK(drive_id_from_boot(NULL, sizeof b, id, sizeof id) == -1);
}

static void fat(void) {
    unsigned char b[512];
    char id[DRIVE_ID_MAX];
    memset(b, 0, sizeof b);
    put32(b, 32, 0x00F00000u);
    b[66] = 0x29;
    put32(b, 67, 0xCAFEF00Du);
    memcpy(b + 82, "FAT32   ", 8);
    b[510] = 0x55;
    b[511] = 0xAA;
    CHECK(drive_id_from_boot(b, sizeof b, id, sizeof id) == 0);
    CHECK(strcmp(id, "fat32-cafef00d-f00000") == 0);

    memset(b, 0, sizeof b);
    b[19] = 0x00;
    b[20] = 0x80; /* 32768 sectors */
    b[38] = 0x29;
    put32(b, 39, 0x0BADBEEFu);
    memcpy(b + 54, "FAT16   ", 8);
    b[510] = 0x55;
    b[511] = 0xAA;
    CHECK(drive_id_from_boot(b, sizeof b, id, sizeof id) == 0);
    CHECK(strcmp(id, "fat-0badbeef-8000") == 0);

    /* An NTFS or unknown boot sector: no id. */
    memset(b, 0, sizeof b);
    memcpy(b + 3, "NTFS    ", 8);
    b[510] = 0x55;
    b[511] = 0xAA;
    CHECK(drive_id_from_boot(b, sizeof b, id, sizeof id) == -1);
}

static void ufs(void) {
    unsigned char sb[8192];
    char id[DRIVE_ID_MAX];
    memset(sb, 0, sizeof sb);
    put32(sb, 144, 0x5F3E2A10u);
    put32(sb, 148, 0x9C1D7B44u);
    put64(sb, 1080, 0x1D1C5970ull);
    put32(sb, 1372, 0x19540119u);
    CHECK(drive_id_from_ufs(sb, sizeof sb, id, sizeof id) == 0);
    CHECK(strcmp(id, "ufs-5f3e2a109c1d7b44-1d1c5970") == 0);
    CHECK(drive_id_parse(DRIVE_ID_READ_UFS, sb, sizeof sb, id, sizeof id) == 0);
    CHECK(drive_id_parse(DRIVE_ID_READ_BOOT, sb, sizeof sb, id, sizeof id) == -1);
    CHECK(drive_id_parse(DRIVE_ID_READ_NONE, sb, sizeof sb, id, sizeof id) == -1 && id[0] == '\0');
    /* UFS1 magic, a zero half of fs_id, a short read: no id. */
    put32(sb, 1372, 0x00011954u);
    CHECK(drive_id_from_ufs(sb, sizeof sb, id, sizeof id) == -1);
    put32(sb, 1372, 0x19540119u);
    put32(sb, 148, 0);
    CHECK(drive_id_from_ufs(sb, sizeof sb, id, sizeof id) == -1);
    put32(sb, 148, 1);
    CHECK(drive_id_from_ufs(sb, 1375, id, sizeof id) == -1);
    /* The longest id fits DRIVE_ID_MAX. */
    put32(sb, 144, 0xffffffffu);
    put32(sb, 148, 0xffffffffu);
    put64(sb, 1080, 0xffffffffffffffffull);
    CHECK(drive_id_from_ufs(sb, sizeof sb, id, sizeof id) == 0);
    CHECK(strlen(id) < DRIVE_ID_MAX);
}

static void split_dev(void) {
    char d[32], p[16];
    CHECK(drive_id_split_dev("/dev/da1p1", d, sizeof d, p, sizeof p) == 0 && !strcmp(d, "da1") && !strcmp(p, "p1"));
    CHECK(drive_id_split_dev("/dev/ssd1.user", d, sizeof d, p, sizeof p) == 0 && !strcmp(d, "ssd1") &&
          !strcmp(p, "user"));
    CHECK(drive_id_split_dev("/dev/da12", d, sizeof d, p, sizeof p) == 0 && !strcmp(d, "da12") && p[0] == '\0');
    CHECK(drive_id_split_dev("/dev/da1s1a", d, sizeof d, p, sizeof p) == 0 && !strcmp(p, "s1a"));
    CHECK(drive_id_split_dev("/dev/ssd", d, sizeof d, p, sizeof p) == -1);
    CHECK(drive_id_split_dev("/dev/1abc", d, sizeof d, p, sizeof p) == -1);
    CHECK(drive_id_split_dev("da1p1", d, sizeof d, p, sizeof p) == -1);
    CHECK(drive_id_split_dev(NULL, d, sizeof d, p, sizeof p) == -1);
}

static void ident(void) {
    char id[DRIVE_ID_MAX];
    CHECK(drive_id_from_ident("WD-WX12A3456789", "p1", id, sizeof id) == 0 && !strcmp(id, "disk-wdwx12a3456789-p1"));
    CHECK(drive_id_from_ident("575834314134", "", id, sizeof id) == 0 && !strcmp(id, "disk-575834314134"));
    /* Two partitions of one disk differ. */
    {
        char other[DRIVE_ID_MAX];
        CHECK(drive_id_from_ident("575834314134", "p2", other, sizeof other) == 0 && strcmp(id, other) != 0);
    }
    /* Serials many drives share, or none: refused. */
    CHECK(drive_id_from_ident("", "p1", id, sizeof id) == -1 && id[0] == '\0');
    CHECK(drive_id_from_ident("000000000000", "p1", id, sizeof id) == -1);
    CHECK(drive_id_from_ident("FFFF FFFF", "p1", id, sizeof id) == -1);
    CHECK(drive_id_from_ident("ab1", "p1", id, sizeof id) == -1);
    CHECK(drive_id_from_ident("  --  ", "p1", id, sizeof id) == -1);
    CHECK(drive_id_from_ident(NULL, "p1", id, sizeof id) == -1);
    /* A long serial is kept as its hash, and the id still fits. */
    CHECK(drive_id_from_ident("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", "user", id, sizeof id) == 0);
    CHECK(strncmp(id, "disk-h", 6) == 0 && strlen(id) == strlen("disk-h0123456789abcdef-user"));
    {
        char other[DRIVE_ID_MAX];
        CHECK(drive_id_from_ident("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456788", "user", other, sizeof other) == 0);
        CHECK(strcmp(id, other) != 0);
    }
    /* The engine's key rules: letters, digits and '-' only, at most 64. */
    CHECK(drive_id_from_ident("S/N: 12\"34<56>78", "p1", id, sizeof id) == 0 && !strcmp(id, "disk-sn12345678-p1"));
}

static void geom(void) {
    /* A partition geom of the same name comes first and has no ident. */
    static const char xml[] =
        "<mesh><class id=\"0x1\"><name>PART</name>"
        "<geom id=\"0x10\"><class ref=\"0x1\"/><name>da1</name><rank>2</rank><config><scheme>GPT</scheme></config>"
        "<provider id=\"0x11\"><geom ref=\"0x10\"/><name>da1p1</name></provider></geom></class>"
        "<class id=\"0x2\"><name>DISK</name>"
        "<geom id=\"0x20\"><class ref=\"0x2\"/><name>da0</name><config><ident>OTHER1234</ident></config></geom>"
        "<geom id=\"0x21\"><class ref=\"0x2\"/><name>da1</name><rank>1</rank>"
        "<config><fwheads>255</fwheads><ident>575834314134</ident><lunid>x</lunid></config>"
        "<provider id=\"0x22\"><geom ref=\"0x21\"/><name>da1</name></provider></geom></class></mesh>";
    char ident[64];
    CHECK(drive_id_geom_ident(xml, sizeof xml - 1, "da1", ident, sizeof ident) == 0 && !strcmp(ident, "575834314134"));
    CHECK(drive_id_geom_ident(xml, sizeof xml - 1, "da0", ident, sizeof ident) == 0 && !strcmp(ident, "OTHER1234"));
    CHECK(drive_id_geom_ident(xml, sizeof xml - 1, "da2", ident, sizeof ident) == -1 && ident[0] == '\0');
    CHECK(drive_id_geom_ident(xml, sizeof xml - 1, "da", ident, sizeof ident) == -1);
    CHECK(drive_id_geom_ident(xml, sizeof xml - 1, "", ident, sizeof ident) == -1);
    /* Cut off before the ident closes: none. */
    CHECK(drive_id_geom_ident(xml, (size_t)(strstr(xml, "575834") - xml) + 3, "da1", ident, sizeof ident) == -1);
}

static void marker(void) {
    char id[DRIVE_ID_MAX];
    static const char ok[] = "mark-0123456789abcdef0123456789abcdef\n";
    CHECK(drive_id_from_marker(ok, sizeof ok - 1, id, sizeof id) == 0 &&
          !strcmp(id, "mark-0123456789abcdef0123456789abcdef"));
    CHECK(drive_id_from_marker("  mark-0123456789abcdef\r\n", 25, id, sizeof id) == 0 &&
          !strcmp(id, "mark-0123456789abcdef"));
    CHECK(drive_id_from_marker("mark-0123", 9, id, sizeof id) == -1 && id[0] == '\0');
    CHECK(drive_id_from_marker("mark-0123456789ABCDEF", 21, id, sizeof id) == -1);
    CHECK(drive_id_from_marker("disk-0123456789abcdef", 21, id, sizeof id) == -1);
    CHECK(drive_id_from_marker("mark-0123456789abcdef0123456789abcdef0", 38, id, sizeof id) == -1);
    CHECK(drive_id_from_marker("", 0, id, sizeof id) == -1);
}

static void why_text(void) {
    char why[24] = "";
    unsigned char b[512];
    char seen[96];
    drive_id_why_add(why, sizeof why, "ident %s: errno %d", "/dev/da1p1", 1);
    CHECK(strlen(why) == sizeof why - 1); /* cut, never past the end */
    why[0] = '\0';
    drive_id_why_add(why, sizeof why, "a");
    drive_id_why_add(why, sizeof why, "b %d", 2);
    CHECK(!strcmp(why, "a; b 2"));
    memset(b, 0, sizeof b);
    memcpy(b + 3, "NTFS \"\x01\\", 8);
    b[510] = 0x55;
    drive_id_seen(DRIVE_ID_READ_BOOT, b, sizeof b, seen, sizeof seen);
    CHECK(!strcmp(seen, "first 000000, oem 'NTFS ...', sig 5500"));
    drive_id_seen(DRIVE_ID_READ_BOOT, b, 100, seen, sizeof seen);
    CHECK(!strcmp(seen, "only 100 bytes"));
}

/* ── The lookup order, with fake reads ── */
typedef struct {
    const char *ident_ok_dev; /* the device DIOCGIDENT answers on (NULL: none) */
    const char *ident_value;
    const char *geom_value;   /* NULL: no geom ident */
    int boot_serial;          /* 0: the sector holds no exFAT */
    const char *marker;       /* NULL: no marker file */
    char calls[256];
} fake_t;

static void called(fake_t *f, const char *what) {
    size_t n = strlen(f->calls);
    snprintf(f->calls + n, sizeof f->calls - n, "%s%s", n ? "," : "", what);
}

static int fake_ident(void *ctx, const char *dev, char *out, size_t cap, char *note, size_t ncap) {
    fake_t *f = (fake_t *)ctx;
    called(f, dev);
    if (f->ident_ok_dev && !strcmp(dev, f->ident_ok_dev)) {
        snprintf(out, cap, "%s", f->ident_value);
        return 0;
    }
    snprintf(note, ncap, "ioctl errno 25");
    return -1;
}

static int fake_geom(void *ctx, const char *disk, char *out, size_t cap, char *note, size_t ncap) {
    fake_t *f = (fake_t *)ctx;
    called(f, "geom");
    (void)disk;
    if (f->geom_value) {
        snprintf(out, cap, "%s", f->geom_value);
        return 0;
    }
    snprintf(note, ncap, "sysctl errno 2");
    return -1;
}

static long fake_sector(void *ctx, const char *dev, unsigned long long at, unsigned char *buf, size_t want,
                        char *note, size_t ncap) {
    fake_t *f = (fake_t *)ctx;
    (void)dev;
    (void)at;
    called(f, "sector");
    if (f->boot_serial < 0) {
        snprintf(note, ncap, "open errno 1");
        return -1;
    }
    memset(buf, 0, want);
    if (f->boot_serial) exfat_sector(buf, (unsigned)f->boot_serial, 0x1000);
    return (long)want;
}

static long fake_marker(void *ctx, const char *path, char *buf, size_t cap, char *note, size_t ncap) {
    fake_t *f = (fake_t *)ctx;
    called(f, "marker");
    CHECK(strstr(path, "/" DRIVE_ID_MARKER_NAME) != NULL);
    if (!f->marker) {
        snprintf(note, ncap, "none");
        return -1;
    }
    snprintf(buf, cap, "%s", f->marker);
    return (long)strlen(buf);
}

static const drive_id_ops_t fake_ops = {fake_ident, fake_geom, fake_sector, fake_marker};

static int run(fake_t *f, int kind, const char *on, const char *from, int marker_only, char *id, char *wd, char *wm) {
    static unsigned char sec[DRIVE_ID_UFS_BYTES];
    f->calls[0] = '\0';
    return drive_id_lookup(&fake_ops, f, kind, on, from, marker_only, sec, id, wd, DRIVE_ID_WHY_MAX, wm, 96);
}

static void order(void) {
    char id[DRIVE_ID_MAX], wd[DRIVE_ID_WHY_MAX], wm[96];
    fake_t f;
    /* 1. The serial on the partition: nothing else is read. */
    memset(&f, 0, sizeof f);
    f.ident_ok_dev = "/dev/da1p1";
    f.ident_value = "575834314134";
    CHECK(run(&f, DRIVE_ID_READ_BOOT, "/mnt/usb0", "/dev/da1p1", 0, id, wd, wm) == DRIVE_ID_FROM_IDENT);
    CHECK(!strcmp(id, "disk-575834314134-p1") && !strcmp(f.calls, "/dev/da1p1") && !strcmp(wd, "ident /dev/da1p1: ok"));
    /* The partition says nothing, the whole disk does: the same id. */
    f.ident_ok_dev = "/dev/da1";
    CHECK(run(&f, DRIVE_ID_READ_BOOT, "/mnt/usb0", "/dev/da1p1", 0, id, wd, wm) == DRIVE_ID_FROM_IDENT);
    CHECK(!strcmp(id, "disk-575834314134-p1") && !strcmp(f.calls, "/dev/da1p1,/dev/da1"));
    CHECK(!strcmp(wd, "ident /dev/da1p1: ioctl errno 25; ident /dev/da1: ok"));
    /* No device answers: the kernel's GEOM list. */
    memset(&f, 0, sizeof f);
    f.geom_value = "575834314134";
    CHECK(run(&f, DRIVE_ID_READ_BOOT, "/mnt/usb0", "/dev/da1p1", 0, id, wd, wm) == DRIVE_ID_FROM_GEOM);
    CHECK(!strcmp(id, "disk-575834314134-p1") && !strcmp(f.calls, "/dev/da1p1,/dev/da1,geom"));
    /* 2. No serial anywhere (or one many drives share): the boot sector. */
    memset(&f, 0, sizeof f);
    f.ident_ok_dev = "/dev/da1p1";
    f.ident_value = "000000000000";
    f.boot_serial = 0x1234abcd;
    CHECK(run(&f, DRIVE_ID_READ_BOOT, "/mnt/usb0", "/dev/da1p1", 0, id, wd, wm) == DRIVE_ID_FROM_SECTOR);
    CHECK(!strcmp(id, "exfat-1234abcd-1000") && !strcmp(f.calls, "/dev/da1p1,/dev/da1,geom,sector"));
    CHECK(strstr(wd, "'000000000000' can't tell drives apart") && strstr(wd, "boot /dev/da1p1: ok"));
    /* 3. Nothing on the device: the marker file. */
    memset(&f, 0, sizeof f);
    f.boot_serial = -1;
    f.marker = "mark-00112233445566778899aabbccddeeff\n";
    CHECK(run(&f, DRIVE_ID_READ_BOOT, "/mnt/usb0", "/dev/da1p1", 0, id, wd, wm) == DRIVE_ID_FROM_MARKER);
    CHECK(!strcmp(id, "mark-00112233445566778899aabbccddeeff") && !strcmp(wm, "mark: ok"));
    CHECK(!strcmp(wd, "ident /dev/da1p1: ioctl errno 25; ident /dev/da1: ioctl errno 25; geom da1: sysctl errno 2; "
                      "boot /dev/da1p1: open errno 1"));
    /* None at all: no id, and the why text says what each step gave. */
    f.marker = NULL;
    f.boot_serial = 0;
    CHECK(run(&f, DRIVE_ID_READ_BOOT, "/mnt/usb0", "/dev/da1p1", 0, id, wd, wm) == DRIVE_ID_FROM_NONE);
    CHECK(id[0] == '\0' && !strcmp(wm, "mark: none"));
    CHECK(strstr(wd, "boot /dev/da1p1: 4096 of 4096 bytes, no id (first 000000, oem '........', sig 0000)"));
    /* The M.2's bfs: no sector read, straight to the marker after the serial. */
    memset(&f, 0, sizeof f);
    CHECK(run(&f, DRIVE_ID_READ_OTHER, "/mnt/ext1", "/dev/ssd1.user", 0, id, wd, wm) == DRIVE_ID_FROM_NONE);
    CHECK(!strcmp(f.calls, "/dev/ssd1.user,/dev/ssd1,geom,marker"));
    CHECK(strstr(wd, "no serial in this file system") != NULL);
    f.ident_ok_dev = "/dev/ssd1";
    f.ident_value = "S6S2NS0T123456";
    CHECK(run(&f, DRIVE_ID_READ_OTHER, "/mnt/ext1", "/dev/ssd1.user", 0, id, wd, wm) == DRIVE_ID_FROM_IDENT);
    CHECK(!strcmp(id, "disk-s6s2ns0t123456-user"));
    /* Looking again for a drive without an id: the marker only, the device notes untouched. */
    memset(&f, 0, sizeof f);
    f.marker = "mark-0123456789abcdef";
    snprintf(wd, sizeof wd, "earlier");
    CHECK(run(&f, DRIVE_ID_READ_BOOT, "/mnt/usb0", "/dev/da1p1", 1, id, wd, wm) == DRIVE_ID_FROM_MARKER);
    CHECK(!strcmp(f.calls, "marker") && !strcmp(wd, "earlier") && !strcmp(id, "mark-0123456789abcdef"));
}

int main(void) {
    read_kind();
    split_dev();
    ident();
    geom();
    marker();
    why_text();
    order();
    exfat();
    fat();
    ufs();
    if (fails) {
        printf("drive_id selftest: %d failure(s)\n", fails);
        return 1;
    }
    printf("drive_id selftest: ok\n");
    return 0;
}
