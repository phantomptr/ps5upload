#ifndef PS5UPLOAD_DRIVE_PARTITIONS_H
#define PS5UPLOAD_DRIVE_PARTITIONS_H

/* The mounts of one disk, as drive_sensors.c lists them: every partition of a USB drive is its own
 * filesystem with its own mount point, format and free space. Taking only the first mount whose source
 * starts with the device showed a two-partition drive as the size of the whole disk with the free space
 * of its small first partition. Pure (no statfs, no syscalls), so the host self-test builds it. */

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "json_escape.h"

/* One mounted filesystem, in the units the reply uses. */
typedef struct {
    const char *mount_point; /* f_mntonname: "/mnt/usb1" */
    const char *mount_from;  /* f_mntfromname: "/dev/da1p2" */
    const char *fs_type;     /* f_fstypename: "exfatfs" */
    uint64_t total, used, freeb;
} drive_mount_t;

/* 1 when `from` is the disk `devpath` itself or one of its partitions: "/dev/da1", "/dev/da1p2",
 * "/dev/da1s1". Never "/dev/da10" for "/dev/da1". */
static inline int drive_mount_on_device(const char *from, const char *devpath) {
    if (!from || !devpath || !devpath[0]) return 0;
    size_t dl = strlen(devpath);
    if (strncmp(from, devpath, dl) != 0) return 0;
    char c = from[dl];
    return !(c >= '0' && c <= '9');
}

/* Appends `,"<key>":"<escaped value>"` at buf+pos; the new position, or (size_t)-1 when it does not fit. */
static inline size_t drive_json_str_field(char *buf, size_t cap, size_t pos, const char *key,
                                          const char *val) {
    char esc[2 * 256 + 2];
    json_escape_into(val ? val : "", esc, sizeof esc);
    int n = snprintf(buf + pos, cap - pos, ",\"%s\":\"%s\"", key, esc);
    if (n < 0 || (size_t)n >= cap - pos) return (size_t)-1;
    return pos + (size_t)n;
}

/* Appends one mount as a JSON object. The new position, or (size_t)-1 when it does not fit. */
static inline size_t drive_mount_json(char *buf, size_t cap, size_t pos, const drive_mount_t *m) {
    if (pos >= cap) return (size_t)-1;
    int n = snprintf(buf + pos, cap - pos,
                     "{\"fs_total_bytes\":%llu,\"fs_used_bytes\":%llu,\"fs_free_bytes\":%llu",
                     (unsigned long long)m->total, (unsigned long long)m->used,
                     (unsigned long long)m->freeb);
    if (n < 0 || (size_t)n >= cap - pos) return (size_t)-1;
    pos += (size_t)n;
    if ((pos = drive_json_str_field(buf, cap, pos, "mount_point", m->mount_point)) == (size_t)-1) return pos;
    if ((pos = drive_json_str_field(buf, cap, pos, "mount_from", m->mount_from)) == (size_t)-1) return pos;
    if ((pos = drive_json_str_field(buf, cap, pos, "fs_type", m->fs_type)) == (size_t)-1) return pos;
    if (pos + 1 >= cap) return (size_t)-1;
    buf[pos++] = '}';
    buf[pos] = '\0';
    return pos;
}

/* Appends `,"partitions":[...]` with every mount of `devpath` among mounts[0..n), in mount-table
 * order (empty filesystems, total 0, left out). All or nothing: when the list does not fit, nothing is
 * written and `pos` comes back unchanged, so the drive's object stays valid JSON without it. */
static inline size_t drive_partitions_json(char *buf, size_t cap, size_t pos, const drive_mount_t *mounts,
                                           int n, const char *devpath) {
    size_t start = pos;
    int count = 0;
    static const char head[] = ",\"partitions\":[";
    if (!buf || start >= cap) return start;
    if (pos + sizeof head >= cap) goto cut;
    memcpy(buf + pos, head, sizeof head - 1);
    pos += sizeof head - 1;
    for (int k = 0; k < n; k++) {
        if (!drive_mount_on_device(mounts[k].mount_from, devpath) || mounts[k].total == 0) continue;
        if (count > 0) {
            if (pos + 1 >= cap) goto cut;
            buf[pos++] = ',';
        }
        pos = drive_mount_json(buf, cap, pos, &mounts[k]);
        if (pos == (size_t)-1) goto cut;
        count++;
    }
    if (pos + 1 >= cap) goto cut;
    buf[pos++] = ']';
    buf[pos] = '\0';
    return pos;
cut:
    buf[start] = '\0';
    return start;
}

#endif /* PS5UPLOAD_DRIVE_PARTITIONS_H */
