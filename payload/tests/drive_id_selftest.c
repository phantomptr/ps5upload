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

int main(void) {
    read_kind();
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
