/*
 * Drive SMART / temperature sensors for ps5upload.
 *
 * Enumerates /dev/daN block devices, reads temperature via SCSI LOG
 * SENSE (CAM pass-through, page 0x0D), and collects capacity, ident,
 * and filesystem usage. Ported from elf-arsenal's drive_sensors.c,
 * adapted to emit legacy-compatible JSON instead of an HTTP response.
 * elf-arsenal (https://git.etawen.dev/soniciso/elf-arsenal, soniciso and
 * contributors) is GPL-3.0-or-later per its README; this file is part of
 * ps5upload, GPL-3.0-or-later.
 */

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <fcntl.h>
#include <unistd.h>
#include <errno.h>
#include <sys/ioctl.h>
#include <sys/disk.h>
#include <sys/statvfs.h>
#include <sys/param.h>
#include <sys/mount.h>

/* CAM/SCSI headers for LOG SENSE pass-through. These are available
 * in the PS5 SDK's FreeBSD 11 userland headers. */
#include <cam/cam.h>
#include <cam/cam_ccb.h>
#include <cam/scsi/scsi_all.h>
#include <cam/scsi/scsi_pass.h>

#include "drive_sensors.h"
#include "drive_partitions.h"
#include "shell_builtin.h" /* mntinfo_snapshot */
#include "json_escape.h"

#define MAX_DA_DEVS     10
#define LOG_SENSE_TEMP  0x0D
#define LOG_BUF_LEN     64
#define CAM_TIMEOUT_MS  5000

/* Send LOG SENSE page 0x0D (Temperature) via CAMIOCOMMAND on an open fd.
   Returns temperature in Celsius, or negative on any failure. */
static int
read_scsi_temp(int fd)
{
    uint8_t buf[LOG_BUF_LEN];
    memset(buf, 0, sizeof(buf));

    union ccb ccb;
    memset(&ccb, 0, sizeof(ccb));

    ccb.ccb_h.func_code = XPT_SCSI_IO;
    ccb.ccb_h.flags     = CAM_DIR_IN;
    ccb.ccb_h.timeout   = CAM_TIMEOUT_MS;

    ccb.csio.data_ptr   = buf;
    ccb.csio.dxfer_len  = LOG_BUF_LEN;
    ccb.csio.sense_len  = 32;
    ccb.csio.cdb_len    = 10;
    ccb.csio.tag_action = CAM_TAG_ACTION_NONE;

    /* LOG SENSE CDB (10-byte) */
    uint8_t *cdb = ccb.csio.cdb_io.cdb_bytes;
    cdb[0] = LOG_SENSE;                                  /* opcode 0x4D    */
    cdb[1] = 0;                                          /* SP=0           */
    cdb[2] = SLS_PAGE_CTRL_CUMULATIVE | LOG_SENSE_TEMP;  /* page 0x0D      */
    cdb[3] = 0;                                          /* subpage 0      */
    cdb[4] = 0;                                          /* reserved       */
    cdb[5] = 0;                                          /* param ptr hi   */
    cdb[6] = 0;                                          /* param ptr lo   */
    cdb[7] = 0;                                          /* alloc len hi   */
    cdb[8] = LOG_BUF_LEN;                               /* alloc len lo   */
    cdb[9] = 0;                                          /* control        */

    if (ioctl(fd, CAMIOCOMMAND, &ccb) < 0)
        return -1;
    if ((ccb.ccb_h.status & CAM_STATUS_MASK) != CAM_REQ_CMP)
        return -2;

    /* Temperature log page response:
     *   [0] page code 0x0D
     *   [2-3] page length
     *   [4-5] param code 0x0000
     *   [6] flags
     *   [7] param length = 2
     *   [8] reserved
     *   [9] temperature in Celsius (0xFF = not available)
     */
    if (buf[0] != LOG_SENSE_TEMP)
        return -3;
    if (buf[9] == 0xFF)
        return -4;  /* drive reports temp not available */

    return (int)(uint8_t)buf[9];
}

/* Find filesystem usage for a block device by scanning the live mount
   table. USB / extended-storage drives mount at varied points, so we
   match the device node rather than guessing daN → /mnt/extN.
   Returns 0 and fills total/used/free + mountpoint on success. */
static int
fs_usage_for_device(const char *devpath, uint64_t *total,
                    uint64_t *used, uint64_t *freeb,
                    char *mnt_out, size_t mnt_sz)
{
    /* Never getmntinfo() itself: it hands back libc's one shared array, which the next call from
     * any thread rewrites or reallocates (volumes, mount, unmount and the shell all ask), and this
     * walk then read freed memory. mntinfo_snapshot gives a private copy. */
    struct statfs *mnt = NULL;
    int n = mntinfo_snapshot(&mnt);
    if (n <= 0 || !mnt) {
        free(mnt);
        return -1;
    }
    size_t dl = strlen(devpath);
    for (int k = 0; k < n; k++) {
        const char *from = mnt[k].f_mntfromname;
        if (strncmp(from, devpath, dl) != 0) continue;
        /* next char must end the device name or start a partition
         * (not a digit, so /dev/da1 doesn't match /dev/da10) */
        char c = from[dl];
        if (c != '\0' && (c >= '0' && c <= '9')) continue;
        uint64_t bs = (uint64_t)mnt[k].f_bsize;
        uint64_t t  = (uint64_t)mnt[k].f_blocks * bs;
        /* Free is what a writer can take (f_bavail), as the volume list counts it: f_bfree
         * also counts the blocks the system holds back. Used is what is really in use. */
        uint64_t all = (uint64_t)mnt[k].f_bfree * bs;
        uint64_t f  = mnt[k].f_bavail > 0 ? (uint64_t)mnt[k].f_bavail * bs : 0;
        if (t == 0) continue;
        *total = t; *freeb = f; *used = (t > all) ? (t - all) : 0;
        if (mnt_out && mnt_sz) snprintf(mnt_out, mnt_sz, "%s", mnt[k].f_mntonname);
        free(mnt);
        return 0;
    }
    free(mnt);
    return -1;
}

/* Append `,"partitions":[...]`: every mount of the disk, one per partition, with its mount point,
   source and format. The drive-level fs_* fields stay the first mount's, as older engines and
   clients read them. */
static size_t
append_partitions_json(char *buf, size_t cap, size_t pos, const char *devpath)
{
    struct statfs *mnt = NULL;
    int n = mntinfo_snapshot(&mnt);
    if (n <= 0 || !mnt) {
        free(mnt);
        return pos;
    }
    drive_mount_t *list = calloc((size_t)n, sizeof(*list));
    if (list) {
        for (int k = 0; k < n; k++) {
            /* Free is what a writer can take (f_bavail), as fs_usage_for_device counts it. */
            uint64_t bs  = (uint64_t)mnt[k].f_bsize;
            uint64_t t   = (uint64_t)mnt[k].f_blocks * bs;
            uint64_t all = (uint64_t)mnt[k].f_bfree * bs;
            list[k].mount_point = mnt[k].f_mntonname;
            list[k].mount_from  = mnt[k].f_mntfromname;
            list[k].fs_type     = mnt[k].f_fstypename;
            list[k].total       = t;
            list[k].used        = (t > all) ? (t - all) : 0;
            list[k].freeb       = mnt[k].f_bavail > 0 ? (uint64_t)mnt[k].f_bavail * bs : 0;
        }
        pos = drive_partitions_json(buf, cap, pos, list, n, devpath);
        free(list);
    }
    free(mnt);
    return pos;
}

/* Append a JSON object for one drive to the output buffer.
   Returns the new buffer position, or the original position if nothing
   was appended (not enough room).
   NOTE: snprintf returns the number of chars that *would have been
   written*. We clamp after each call so pos never exceeds cap, and
   we stop appending once truncation begins. */
static size_t
append_drive_json(char *buf, size_t cap, size_t pos, int first,
                  const char *devpath, off_t media_size,
                  const char *ident, int temp, int temp_err,
                  int has_fs, uint64_t fs_total, uint64_t fs_used,
                  uint64_t fs_free, const char *mount_point)
{
    /* Worst case: all fields populated ≈ 350 chars. Check once. */
    if (pos + 400 > cap) return pos;

    if (!first && pos + 1 < cap) {
        buf[pos++] = ',';
    }

    int n;
    n = snprintf(buf + pos, cap - pos,
        "{\"device\":\"%s\",\"size_bytes\":%lld",
        devpath, (long long)media_size);
    if ((size_t)n >= cap - pos) { pos = cap - 1; goto close_obj; }
    pos += (size_t)n;

    if (ident && ident[0]) {
        /* The drive's own text (model, serial), straight from the device: escaped, and anything
         * outside ASCII replaced. One `"`, backslash or stray byte in it made the whole reply
         * invalid JSON, and the engine drops a reply it cannot parse. */
        char ident_esc[2 * DISK_IDENT_SIZE + 2];
        json_escape_into(ident, ident_esc, sizeof(ident_esc));
        for (char *p = ident_esc; *p; p++)
            if ((unsigned char)*p >= 0x7f) *p = '?';
        n = snprintf(buf + pos, cap - pos, ",\"ident\":\"%s\"", ident_esc);
        if ((size_t)n >= cap - pos) { pos = cap - 1; goto close_obj; }
        pos += (size_t)n;
    }

    if (temp >= 0) {
        n = snprintf(buf + pos, cap - pos, ",\"temp_c\":%d", temp);
        if ((size_t)n >= cap - pos) { pos = cap - 1; goto close_obj; }
        pos += (size_t)n;
    } else if (temp_err != 0) {
        n = snprintf(buf + pos, cap - pos, ",\"temp_err\":%d", temp_err);
        if ((size_t)n >= cap - pos) { pos = cap - 1; goto close_obj; }
        pos += (size_t)n;
    }

    if (has_fs) {
        n = snprintf(buf + pos, cap - pos,
            ",\"fs_total_bytes\":%llu,\"fs_used_bytes\":%llu,\"fs_free_bytes\":%llu",
            (unsigned long long)fs_total,
            (unsigned long long)fs_used,
            (unsigned long long)fs_free);
        if ((size_t)n >= cap - pos) { pos = cap - 1; goto close_obj; }
        pos += (size_t)n;

        if (mount_point && mount_point[0]) {
            /* A mount point is a path, and a path may hold a quote or a backslash. */
            char mp_esc[2 * MNAMELEN + 2];
            json_escape_into(mount_point, mp_esc, sizeof(mp_esc));
            n = snprintf(buf + pos, cap - pos,
                ",\"mount_point\":\"%s\"", mp_esc);
            if ((size_t)n >= cap - pos) { pos = cap - 1; goto close_obj; }
            pos += (size_t)n;
        }
        pos = append_partitions_json(buf, cap, pos, devpath);
    }

close_obj:
    if (pos < cap) buf[pos++] = '}';
    return pos;
}

/* Append a JSON object for one fixed-storage entry. */
static size_t
append_fixed_json(char *buf, size_t cap, size_t pos, int first,
                  const char *label, uint64_t total,
                  uint64_t used, uint64_t freeb)
{
    if (pos + 200 > cap) return pos;
    if (!first && pos + 1 < cap) buf[pos++] = ',';
    int n = snprintf(buf + pos, cap - pos,
        "{\"label\":\"%s\",\"fs_total_bytes\":%llu,\"fs_used_bytes\":%llu,\"fs_free_bytes\":%llu}",
        label,
        (unsigned long long)total,
        (unsigned long long)used,
        (unsigned long long)freeb);
    if ((size_t)n >= cap - pos) return cap - 1;
    pos += (size_t)n;
    return pos;
}

int
drive_sensors_get_json(char *out, size_t out_cap, size_t *out_written,
                       const char **err_reason_out)
{
    if (!out || out_cap < 32) {
        if (err_reason_out) *err_reason_out = "buffer_too_small";
        return -1;
    }

    size_t pos = 0;
    pos += snprintf(out + pos, out_cap - pos, "{\"drives\":[");
    int drive_count = 0;

    for (int i = 0; i < MAX_DA_DEVS; i++) {
        char devpath[32];
        snprintf(devpath, sizeof(devpath), "/dev/da%d", i);

        int fd = open(devpath, O_RDONLY | O_NONBLOCK);
        if (fd < 0) {
            if (errno != ENOENT) {
                /* Device node exists but access denied — report it. */
                if (drive_count > 0 && pos < out_cap) out[pos++] = ',';
                int dn = snprintf(out + pos, out_cap - pos,
                    "{\"device\":\"%s\",\"access_denied\":true}", devpath);
                if ((size_t)dn >= out_cap - pos) { pos = out_cap - 1; break; }
                pos += (size_t)dn;
                drive_count++;
            }
            continue;
        }

        /* Confirm it's a real block device. */
        off_t media_size = 0;
        if (ioctl(fd, DIOCGMEDIASIZE, &media_size) < 0) {
            close(fd);
            continue;
        }

        /* Disk identifier string (vendor/model/serial). */
        char ident[DISK_IDENT_SIZE];
        memset(ident, 0, sizeof(ident));
        const char *ident_str = NULL;
        if (ioctl(fd, DIOCGIDENT, ident) == 0 && ident[0] != '\0')
            ident_str = ident;

        /* Temperature via SCSI LOG SENSE. */
        int temp = read_scsi_temp(fd);
        close(fd);

        /* Filesystem usage from the mount table. */
        uint64_t fs_total = 0, fs_used = 0, fs_free = 0;
        char mount_point[128] = {0};
        int has_fs = (fs_usage_for_device(devpath, &fs_total, &fs_used,
                                          &fs_free, mount_point,
                                          sizeof(mount_point)) == 0);

        size_t new_pos = append_drive_json(out, out_cap, pos,
            drive_count == 0, devpath, media_size, ident_str,
            temp, (temp < 0) ? temp : 0, has_fs,
            fs_total, fs_used, fs_free, mount_point);
        if (new_pos > pos) {
            pos = new_pos;
            drive_count++;
        }
    }

    /* Close drives array, start storage array. */
    pos += snprintf(out + pos, out_cap - pos, "],\"storage\":[");

    /* Fixed PS5 storage: internal SSD + M.2 expansion. */
    static const struct { const char *label; const char *path; int own_mount; } fixed[] = {
        { "Internal SSD", "/user", 0 },
        /* Only when /mnt/ext1 is a mount of its own: statvfs on a bare /mnt/ext1 folder (no M.2
         * fitted) answers for /mnt's tmpfs, and the client shows this entry as the M.2 drive. */
        { "M.2 Expansion", "/mnt/ext1", 1 },
    };

    int storage_count = 0;
    for (int j = 0; j < (int)(sizeof(fixed)/sizeof(fixed[0])); j++) {
        struct statvfs sv;
        if (statvfs(fixed[j].path, &sv) != 0 || sv.f_blocks == 0) continue;
        if (fixed[j].own_mount) {
            struct statfs sf;
            if (statfs(fixed[j].path, &sf) != 0 || strcmp(sf.f_mntonname, fixed[j].path) != 0) continue;
        }
        uint64_t total = (uint64_t)sv.f_blocks * sv.f_frsize;
        /* Free as the volume list and the storage check count it (f_bavail): the internal SSD
         * holds back about 150 GB for the system, which f_bfree counted as free. */
        uint64_t all   = (uint64_t)sv.f_bfree  * sv.f_frsize;
        uint64_t freeb = (uint64_t)sv.f_bavail * sv.f_frsize;
        uint64_t used  = (total > all) ? (total - all) : 0;
        pos = append_fixed_json(out, out_cap, pos, storage_count == 0,
                                fixed[j].label, total, used, freeb);
        storage_count++;
    }

    if (pos + 4 > out_cap) {
        if (err_reason_out) *err_reason_out = "buffer_overflow";
        return -1;
    }
    out[pos++] = ']';
    out[pos++] = '}';
    out[pos] = '\0';

    *out_written = pos;
    return 0;
}
