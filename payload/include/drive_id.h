/* A drive's identity that survives reconnecting it (#1161): /mnt/usb0 and /mnt/usb1 swap when two
 * USB drives are plugged in in another order, so the app names a drive by what its file system
 * says about itself, never by where it is mounted.
 *
 * The id comes from bytes the format tool wrote once and nothing rewrites while the drive is in
 * use: the exFAT / FAT volume serial number in the boot sector, or the UFS2 superblock's fs_id.
 * The file system's size goes into the id too, so two drives would need the same serial AND the
 * same size to share one. statfs's f_fsid is not used: for most file systems the kernel makes it
 * up at each mount.
 *
 * Reading is the caller's job (a read-only open of the device the drive is mounted from, see
 * drive_id_read_kind); everything here is pure, so the host self-test covers it. */
#ifndef PS5UPLOAD_DRIVE_ID_H
#define PS5UPLOAD_DRIVE_ID_H

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

/* Room for the longest id ("ufs-" + 16 hex + "-" + 16 hex) and its NUL. */
#define DRIVE_ID_MAX 48

/* What the reader fetches for a kind (see drive_id_read_kind). Both are whole 4 KiB sectors, so a
 * drive with 4096-byte sectors reads them as well as a 512-byte one. */
#define DRIVE_ID_BOOT_OFFSET 0u
#define DRIVE_ID_BOOT_BYTES 4096u
#define DRIVE_ID_UFS_OFFSET 65536u /* UFS2's superblock (SBLOCK_UFS2) */
#define DRIVE_ID_UFS_BYTES 8192u

enum {
    DRIVE_ID_READ_NONE = 0,
    /* exFAT / FAT: the boot sector at the start of the partition. */
    DRIVE_ID_READ_BOOT = 1,
    /* UFS (extended storage, M.2): the superblock 64 KiB in. */
    DRIVE_ID_READ_UFS = 2,
};

static inline uint32_t drive_id_le32(const unsigned char *p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static inline uint64_t drive_id_le64(const unsigned char *p) {
    return (uint64_t)drive_id_le32(p) | ((uint64_t)drive_id_le32(p + 4) << 32);
}

static inline int drive_id_slot_path(const char *path, const char *prefix) {
    size_t n = strlen(prefix);
    const char *s;
    if (strncmp(path, prefix, n) != 0) return 0;
    s = path + n;
    if (*s < '0' || *s > '9') return 0;
    while (*s >= '0' && *s <= '9') s++;
    return *s == '\0';
}

/* Which read identifies the drive mounted at `path` from `from` with file system `fstype` (statfs's
 * f_mntonname, f_mntfromname, f_fstypename). Only the drive slots (/mnt/usbN, /mnt/extN) mounted
 * straight from a device node: internal storage is always the same drive (the caller names it
 * "internal"), and a disk image, a nullfs view or anything else gets no id, so the app shows it by
 * its path alone. */
static inline int drive_id_read_kind(const char *path, const char *fstype, const char *from) {
    if (!path || !fstype || !from) return DRIVE_ID_READ_NONE;
    if (!drive_id_slot_path(path, "/mnt/usb") && !drive_id_slot_path(path, "/mnt/ext"))
        return DRIVE_ID_READ_NONE;
    if (strncmp(from, "/dev/", 5) != 0 || from[5] == '\0') return DRIVE_ID_READ_NONE;
    if (strncmp(from, "/dev/lvd", 8) == 0 || strncmp(from, "/dev/md", 7) == 0) return DRIVE_ID_READ_NONE;
    if (strstr(from, "..")) return DRIVE_ID_READ_NONE;
    if (strcmp(fstype, "exfatfs") == 0 || strcmp(fstype, "exfat") == 0 || strcmp(fstype, "msdosfs") == 0)
        return DRIVE_ID_READ_BOOT;
    if (strcmp(fstype, "ufs") == 0) return DRIVE_ID_READ_UFS;
    return DRIVE_ID_READ_NONE;
}

/* The id from an exFAT / FAT boot sector (`n` bytes read from the start of the partition).
 * Returns 0 and fills `out`, or -1 when the sector is not one of them or carries no serial. A
 * serial of 0 is refused: it is what a tool that sets none leaves, so many drives could share it. */
static inline int drive_id_from_boot(const unsigned char *b, size_t n, char *out, size_t cap) {
    uint32_t serial;
    int w;
    if (!b || !out || cap == 0 || n < 512) return -1;
    out[0] = '\0';
    if (b[510] != 0x55 || b[511] != 0xAA) return -1;
    if (memcmp(b + 3, "EXFAT   ", 8) == 0) {
        /* VolumeLength (sectors) at 72, VolumeSerialNumber at 100. */
        uint64_t sectors = drive_id_le64(b + 72);
        serial = drive_id_le32(b + 100);
        if (serial == 0 || sectors == 0) return -1;
        w = snprintf(out, cap, "exfat-%08x-%llx", (unsigned)serial, (unsigned long long)sectors);
    } else if (b[66] == 0x29 && memcmp(b + 82, "FAT32   ", 8) == 0) {
        /* FAT32: BS_VolID at 67 (signature 0x29 at 66), BPB_TotSec32 at 32. */
        uint32_t sectors = drive_id_le32(b + 32);
        serial = drive_id_le32(b + 67);
        if (serial == 0 || sectors == 0) return -1;
        w = snprintf(out, cap, "fat32-%08x-%x", (unsigned)serial, (unsigned)sectors);
    } else if (b[38] == 0x29 && memcmp(b + 54, "FAT", 3) == 0) {
        /* FAT12/16: BS_VolID at 39 (signature at 38); BPB_TotSec16 at 19, else TotSec32 at 32. */
        uint32_t sectors = (uint32_t)b[19] | ((uint32_t)b[20] << 8);
        if (sectors == 0) sectors = drive_id_le32(b + 32);
        serial = drive_id_le32(b + 39);
        if (serial == 0 || sectors == 0) return -1;
        w = snprintf(out, cap, "fat-%08x-%x", (unsigned)serial, (unsigned)sectors);
    } else {
        return -1;
    }
    if (w < 0 || (size_t)w >= cap) {
        out[0] = '\0';
        return -1;
    }
    return 0;
}

/* The id from a UFS2 superblock (`n` bytes read at DRIVE_ID_UFS_OFFSET): fs_id[2] (offset 144),
 * set from the time and a random number when the drive was formatted, and fs_size (offset 1080).
 * The magic (offset 1372) must be UFS2's, and an fs_id with a zero half is refused (the kernel
 * makes one up per mount for those). */
static inline int drive_id_from_ufs(const unsigned char *sb, size_t n, char *out, size_t cap) {
    uint32_t id0, id1;
    uint64_t size;
    int w;
    if (!sb || !out || cap == 0 || n < 1376) return -1;
    out[0] = '\0';
    if (drive_id_le32(sb + 1372) != 0x19540119u) return -1;
    id0 = drive_id_le32(sb + 144);
    id1 = drive_id_le32(sb + 148);
    size = drive_id_le64(sb + 1080);
    if (id0 == 0 || id1 == 0 || size == 0) return -1;
    w = snprintf(out, cap, "ufs-%08x%08x-%llx", (unsigned)id0, (unsigned)id1, (unsigned long long)size);
    if (w < 0 || (size_t)w >= cap) {
        out[0] = '\0';
        return -1;
    }
    return 0;
}

/* The id from what was read for `kind`. */
static inline int drive_id_parse(int kind, const unsigned char *buf, size_t n, char *out, size_t cap) {
    if (kind == DRIVE_ID_READ_BOOT) return drive_id_from_boot(buf, n, out, cap);
    if (kind == DRIVE_ID_READ_UFS) return drive_id_from_ufs(buf, n, out, cap);
    if (out && cap) out[0] = '\0';
    return -1;
}

#endif /* PS5UPLOAD_DRIVE_ID_H */
