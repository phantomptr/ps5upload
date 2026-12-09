/* A drive's identity that survives reconnecting it (#1161): /mnt/usb0 and /mnt/usb1 swap when two
 * USB drives are plugged in in another order, so the app names a drive by what the drive says about
 * itself, never by where it is mounted.
 *
 * Where the id comes from, first that works:
 *   1. The disk's own serial (DIOCGIDENT on the device the drive is mounted from, then on the whole
 *      disk, then the <ident> the kernel lists for that disk in the kern.geom.confxml sysctl, which
 *      needs no device open at all), with the partition's name so two partitions of one disk differ.
 *   2. The file system's serial, written once by the format tool: the exFAT / FAT volume serial in
 *      the boot sector, or the UFS2 superblock's fs_id, each with the file system's size.
 *   3. A marker file, DRIVE_ID_MARKER_NAME at the drive's root, holding "mark-<hex>". The helper
 *      only ever reads it: the engine writes it when the user names a drive that 1 and 2 can't
 *      identify, never on its own.
 * statfs's f_fsid is not used: for most file systems the kernel makes it up at each mount (exFAT
 * and msdosfs build it from the device number, which follows the USB port and plug order).
 *
 * Reading is the caller's job; everything here is pure, so the host self-test covers it. The
 * caller also writes down why each step gave nothing (drive_id_why_add), and fs.volumes sends that
 * as drive_id_why, so a drive without an id says on the next hardware test what failed. */
#ifndef PS5UPLOAD_DRIVE_ID_H
#define PS5UPLOAD_DRIVE_ID_H

#include <stdarg.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

/* Room for the longest id ("ufs-" + 16 hex + "-" + 16 hex) and its NUL. */
#define DRIVE_ID_MAX 48
/* Room for the why text of one drive (drive_id_why_add cuts what does not fit). */
#define DRIVE_ID_WHY_MAX 384
/* The marker file at a drive's root (step 3), and the most of it that is read. */
#define DRIVE_ID_MARKER_NAME ".ps5upload-drive-id"
#define DRIVE_ID_MARKER_BYTES 128u
/* The longest serial kept as it is in an id; a longer one is kept as its hash. */
#define DRIVE_ID_SERIAL_KEEP 24u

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
    /* A drive whose file system this file can't read (the M.2's bfs): the disk serial and the
     * marker file only. */
    DRIVE_ID_READ_OTHER = 3,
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

/* Which reads identify the drive mounted at `path` from `from` with file system `fstype` (statfs's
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
    /* Views and memory file systems are never a drive of their own. */
    if (strcmp(fstype, "nullfs") == 0 || strcmp(fstype, "unionfs") == 0 || strcmp(fstype, "tmpfs") == 0 ||
        strcmp(fstype, "devfs") == 0 || strcmp(fstype, "fdescfs") == 0 || strcmp(fstype, "procfs") == 0)
        return DRIVE_ID_READ_NONE;
    return DRIVE_ID_READ_OTHER;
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

/* Appends one step's note to `why` ("; " between notes). What does not fit is cut. */
static inline void drive_id_why_add(char *why, size_t cap, const char *fmt, ...)
    __attribute__((format(printf, 3, 4)));
static inline void drive_id_why_add(char *why, size_t cap, const char *fmt, ...) {
    size_t len;
    va_list ap;
    if (!why || cap == 0) return;
    len = strnlen(why, cap);
    if (len >= cap - 1) return;
    if (len > 0) {
        int w = snprintf(why + len, cap - len, "; ");
        if (w < 0) return;
        len = strnlen(why, cap);
        if (len >= cap - 1) return;
    }
    va_start(ap, fmt);
    (void)vsnprintf(why + len, cap - len, fmt, ap);
    va_end(ap);
}

/* `src` with only printable ASCII kept ('?' for the rest, no quotes or backslashes), for the why
 * text, which goes into JSON and the log. */
static inline void drive_id_printable(const char *src, char *dst, size_t cap) {
    size_t n = 0;
    if (!dst || cap == 0) return;
    for (; src && *src && n + 1 < cap; src++) {
        unsigned char c = (unsigned char)*src;
        dst[n++] = (c >= 0x20 && c < 0x7f && c != '"' && c != '\\') ? (char)c : '?';
    }
    dst[n] = '\0';
}

/* What a sector read held, for drive_id_why when it gave no id: the 0x55AA signature, the OEM
 * name (bytes 3..10, '.' for what does not print) and, for UFS, the magic. */
static inline void drive_id_seen(int kind, const unsigned char *b, size_t n, char *out, size_t cap) {
    char oem[9];
    if (!out || cap == 0) return;
    out[0] = '\0';
    if (!b) return;
    if (kind == DRIVE_ID_READ_UFS) {
        if (n < 1376) {
            snprintf(out, cap, "only %u bytes", (unsigned)n);
            return;
        }
        snprintf(out, cap, "magic %08x, fs_id %08x/%08x", (unsigned)drive_id_le32(b + 1372),
                 (unsigned)drive_id_le32(b + 144), (unsigned)drive_id_le32(b + 148));
        return;
    }
    if (n < 512) {
        snprintf(out, cap, "only %u bytes", (unsigned)n);
        return;
    }
    for (int i = 0; i < 8; i++) oem[i] = (b[3 + i] >= 0x20 && b[3 + i] < 0x7f && b[3 + i] != '"' &&
                                          b[3 + i] != '\\') ? (char)b[3 + i] : '.';
    oem[8] = '\0';
    snprintf(out, cap, "first %02x%02x%02x, oem '%s', sig %02x%02x", b[0], b[1], b[2], oem, b[510], b[511]);
}

/* The disk and partition of a device node: "/dev/da1p1" -> "da1", "p1"; "/dev/ssd1.user" ->
 * "ssd1", "user"; "/dev/da1" -> "da1", "". The disk is the leading letters and digits. Returns 0,
 * or -1 for a name that does not start that way. */
static inline int drive_id_split_dev(const char *from, char *disk, size_t dcap, char *part, size_t pcap) {
    const char *s, *p;
    size_t dn, pn = 0;
    if (!from || !disk || !part || dcap == 0 || pcap == 0) return -1;
    disk[0] = part[0] = '\0';
    if (strncmp(from, "/dev/", 5) != 0) return -1;
    s = p = from + 5;
    while (*p >= 'a' && *p <= 'z') p++;
    if (p == s || *p < '0' || *p > '9') return -1;
    while (*p >= '0' && *p <= '9') p++;
    dn = (size_t)(p - s);
    if (dn >= dcap) return -1;
    memcpy(disk, s, dn);
    disk[dn] = '\0';
    while (*p == '.' || *p == '_' || *p == '-') p++;
    for (; *p && pn + 1 < pcap; p++) {
        char c = *p;
        if (c >= 'A' && c <= 'Z') c = (char)(c - 'A' + 'a');
        if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) part[pn++] = c;
    }
    part[pn] = '\0';
    return 0;
}

/* The id from a disk serial (DIOCGIDENT or the GEOM <ident>) and the partition's name (from
 * drive_id_split_dev): "disk-<serial>-<part>", lowercase letters and digits only; a serial longer
 * than DRIVE_ID_SERIAL_KEEP is kept as "h" + its 64-bit FNV-1a hash. A serial a drive can share
 * with others is refused (-1): shorter than 4, or one character over and over ("000000000000",
 * "FFFFFFFF"); then the boot sector is tried. */
static inline int drive_id_from_ident(const char *ident, const char *part, char *out, size_t cap) {
    char ser[DRIVE_ID_SERIAL_KEEP + 1];
    char pt[9];
    size_t sn = 0, all = 0;
    uint64_t h = 1469598103934665603ull;
    int same = 1, w;
    char first = 0;
    if (!out || cap == 0) return -1;
    out[0] = '\0';
    if (!ident) return -1;
    for (const char *p = ident; *p; p++) {
        char c = *p;
        if (c >= 'A' && c <= 'Z') c = (char)(c - 'A' + 'a');
        if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9'))) continue;
        if (all == 0) first = c;
        else if (c != first) same = 0;
        h = (h ^ (unsigned char)c) * 1099511628211ull;
        if (sn < DRIVE_ID_SERIAL_KEEP) ser[sn++] = c;
        all++;
    }
    ser[sn] = '\0';
    if (all < 4 || same) return -1;
    if (all > DRIVE_ID_SERIAL_KEEP) snprintf(ser, sizeof ser, "h%016llx", (unsigned long long)h);
    snprintf(pt, sizeof pt, "%s", part ? part : "");
    for (char *q = pt; *q; q++)
        if (!((*q >= 'a' && *q <= 'z') || (*q >= '0' && *q <= '9'))) *q = 'x';
    w = pt[0] ? snprintf(out, cap, "disk-%s-%s", ser, pt) : snprintf(out, cap, "disk-%s", ser);
    if (w < 0 || (size_t)w >= cap) {
        out[0] = '\0';
        return -1;
    }
    return 0;
}

/* The <ident> of the geom named `disk` in kern.geom.confxml (`xml`, `n` bytes): the DISK geom's
 * <config> carries it, a partition geom of the same name has none. Copies it (XML entities left as
 * they are: drive_id_from_ident keeps only letters and digits) and returns 0, or -1 when no geom of
 * that name has one. */
static inline int drive_id_geom_ident(const char *xml, size_t n, const char *disk, char *ident, size_t cap) {
    char want[64];
    size_t wn;
    const char *p, *end;
    if (!xml || !disk || !ident || cap == 0) return -1;
    ident[0] = '\0';
    wn = (size_t)snprintf(want, sizeof want, "<name>%s</name>", disk);
    if (wn >= sizeof want || disk[0] == '\0') return -1;
    end = xml + strnlen(xml, n);
    for (p = xml; p < end;) {
        const char *g = strstr(p, "<geom id=");
        const char *ge, *nm, *id, *ie;
        if (!g || g >= end) break;
        ge = strstr(g, "</geom>");
        if (!ge || ge > end) ge = end;
        nm = strstr(g, "<name>");
        if (nm && nm < ge && strncmp(nm, want, wn) == 0) {
            id = strstr(nm, "<ident>");
            if (id && id < ge) {
                id += 7;
                ie = strstr(id, "</ident>");
                if (ie && ie < ge && ie > id) {
                    size_t len = (size_t)(ie - id);
                    if (len >= cap) len = cap - 1;
                    memcpy(ident, id, len);
                    ident[len] = '\0';
                    return 0;
                }
            }
        }
        p = ge;
        if (p < end) p += 7;
    }
    return -1;
}

/* The id from a marker file's bytes: its first line, "mark-" and 16 to 32 lowercase hex digits
 * (spaces and a CR around it are allowed). Returns 0, or -1 for anything else. */
static inline int drive_id_from_marker(const char *buf, size_t n, char *out, size_t cap) {
    size_t a = 0, b, hex;
    if (!out || cap == 0) return -1;
    out[0] = '\0';
    if (!buf) return -1;
    while (a < n && (buf[a] == ' ' || buf[a] == '\t')) a++;
    b = a;
    while (b < n && buf[b] != '\n' && buf[b] != '\r' && buf[b] != ' ' && buf[b] != '\t' && buf[b] != '\0') b++;
    if (b - a < 5 + 16 || b - a > 5 + 32 || strncmp(buf + a, "mark-", 5) != 0) return -1;
    for (hex = a + 5; hex < b; hex++)
        if (!((buf[hex] >= '0' && buf[hex] <= '9') || (buf[hex] >= 'a' && buf[hex] <= 'f'))) return -1;
    if (b - a >= cap) return -1;
    memcpy(out, buf + a, b - a);
    out[b - a] = '\0';
    return 0;
}

/* ── The lookup order (drive_id.h's head), with the reads passed in so the host test runs it ──
 *
 * Each read answers 0 (or a byte count) on success, or -1 with a short note of what failed
 * ("open errno 1", "ioctl errno 25"); the lookup writes the notes into the why text. */
typedef struct {
    /* DIOCGIDENT on device node `dev`. */
    int (*ident)(void *ctx, const char *dev, char *ident, size_t cap, char *note, size_t ncap);
    /* The <ident> of geom `disk` (kern.geom.confxml). */
    int (*geom)(void *ctx, const char *disk, char *ident, size_t cap, char *note, size_t ncap);
    /* Up to `want` bytes at `at` of device `dev`: the count read, or -1. */
    long (*sector)(void *ctx, const char *dev, unsigned long long at, unsigned char *buf, size_t want, char *note,
                   size_t ncap);
    /* Up to `cap` bytes of file `path`: the count read, or -1 ("none" when it is not there). */
    long (*marker)(void *ctx, const char *path, char *buf, size_t cap, char *note, size_t ncap);
} drive_id_ops_t;

enum {
    DRIVE_ID_FROM_NONE = 0,
    DRIVE_ID_FROM_IDENT = 1,   /* DIOCGIDENT on the partition or the whole disk */
    DRIVE_ID_FROM_GEOM = 2,    /* kern.geom.confxml */
    DRIVE_ID_FROM_SECTOR = 3,  /* boot sector / UFS superblock */
    DRIVE_ID_FROM_MARKER = 4,  /* the marker file */
};

static inline int drive_id_ident_step(const char *label, const char *what, int rc, const char *ident,
                                      const char *note, const char *part, char *id, char *why, size_t wcap) {
    char shown[33];
    if (rc != 0) {
        drive_id_why_add(why, wcap, "%s %s: %s", label, what, note[0] ? note : "failed");
        return -1;
    }
    if (drive_id_from_ident(ident, part, id, DRIVE_ID_MAX) != 0) {
        drive_id_printable(ident, shown, sizeof shown);
        drive_id_why_add(why, wcap, "%s %s: '%s' can't tell drives apart", label, what, shown);
        return -1;
    }
    drive_id_why_add(why, wcap, "%s %s: ok", label, what);
    return 0;
}

/* Finds the id of the drive mounted at `on` from `from` (`kind` from drive_id_read_kind, not
 * NONE). `marker_only`: only step 3 (a drive whose steps 1 and 2 already gave nothing). `secbuf`
 * holds DRIVE_ID_UFS_BYTES, aligned for a device read. Fills `id` ("" when none), the device
 * steps' notes in `why_dev` and the marker's in `why_mark`; returns a DRIVE_ID_FROM_*. */
static inline int drive_id_lookup(const drive_id_ops_t *ops, void *ctx, int kind, const char *on, const char *from,
                                  int marker_only, unsigned char *secbuf, char *id, char *why_dev, size_t wdcap,
                                  char *why_mark, size_t wmcap) {
    char ident[256], note[96], disk[32], part[16], whole[48];
    id[0] = '\0';
    if (why_dev && wdcap && !marker_only) why_dev[0] = '\0';
    if (why_mark && wmcap) why_mark[0] = '\0';
    if (!marker_only) {
        const int split = drive_id_split_dev(from, disk, sizeof disk, part, sizeof part) == 0;
        int rc;
        /* 1. The disk serial: on the partition (GEOM passes it down from the disk), on the whole
         *    disk, then from the kernel's GEOM list without opening anything. */
        ident[0] = note[0] = '\0';
        rc = ops->ident(ctx, from, ident, sizeof ident, note, sizeof note);
        if (drive_id_ident_step("ident", from, rc, ident, note, split ? part : "", id, why_dev, wdcap) == 0)
            return DRIVE_ID_FROM_IDENT;
        if (split) {
            snprintf(whole, sizeof whole, "/dev/%s", disk);
            if (strcmp(whole, from) != 0) {
                ident[0] = note[0] = '\0';
                rc = ops->ident(ctx, whole, ident, sizeof ident, note, sizeof note);
                if (drive_id_ident_step("ident", whole, rc, ident, note, part, id, why_dev, wdcap) == 0)
                    return DRIVE_ID_FROM_IDENT;
            }
            ident[0] = note[0] = '\0';
            rc = ops->geom(ctx, disk, ident, sizeof ident, note, sizeof note);
            if (drive_id_ident_step("geom", disk, rc, ident, note, part, id, why_dev, wdcap) == 0)
                return DRIVE_ID_FROM_GEOM;
        } else {
            drive_id_why_add(why_dev, wdcap, "no disk name in %s", from);
        }
        /* 2. The file system's serial. */
        if (kind == DRIVE_ID_READ_BOOT || kind == DRIVE_ID_READ_UFS) {
            const size_t want = kind == DRIVE_ID_READ_UFS ? DRIVE_ID_UFS_BYTES : DRIVE_ID_BOOT_BYTES;
            const unsigned long long at = kind == DRIVE_ID_READ_UFS ? DRIVE_ID_UFS_OFFSET : DRIVE_ID_BOOT_OFFSET;
            const char *what = kind == DRIVE_ID_READ_UFS ? "superblock" : "boot";
            long got;
            note[0] = '\0';
            got = ops->sector(ctx, from, at, secbuf, want, note, sizeof note);
            if (got < 0) {
                drive_id_why_add(why_dev, wdcap, "%s %s: %s", what, from, note[0] ? note : "failed");
            } else if (drive_id_parse(kind, secbuf, (size_t)got, id, DRIVE_ID_MAX) == 0) {
                drive_id_why_add(why_dev, wdcap, "%s %s: ok", what, from);
                return DRIVE_ID_FROM_SECTOR;
            } else {
                char seen[96];
                drive_id_seen(kind, secbuf, (size_t)got, seen, sizeof seen);
                drive_id_why_add(why_dev, wdcap, "%s %s: %ld of %u bytes, no id (%s)", what, from, got,
                                 (unsigned)want, seen);
            }
        } else {
            drive_id_why_add(why_dev, wdcap, "no serial in this file system");
        }
    }
    /* 3. The marker file (written by the engine when the user names the drive, never here). */
    {
        char path[160], buf[DRIVE_ID_MARKER_BYTES];
        long got;
        if (snprintf(path, sizeof path, "%s/%s", on, DRIVE_ID_MARKER_NAME) >= (int)sizeof path) {
            drive_id_why_add(why_mark, wmcap, "mark: path too long");
            return DRIVE_ID_FROM_NONE;
        }
        note[0] = '\0';
        got = ops->marker(ctx, path, buf, sizeof buf, note, sizeof note);
        if (got < 0) {
            drive_id_why_add(why_mark, wmcap, "mark: %s", note[0] ? note : "failed");
        } else if (drive_id_from_marker(buf, (size_t)got, id, DRIVE_ID_MAX) != 0) {
            drive_id_why_add(why_mark, wmcap, "mark: %ld bytes, not an id", got);
        } else {
            drive_id_why_add(why_mark, wmcap, "mark: ok");
            return DRIVE_ID_FROM_MARKER;
        }
    }
    return DRIVE_ID_FROM_NONE;
}

#endif /* PS5UPLOAD_DRIVE_ID_H */
