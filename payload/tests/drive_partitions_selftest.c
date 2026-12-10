/* Host tests for drive_partitions.h: the partitions list of one USB drive in the drive sensors reply.
 * Build: see the root Makefile test-payload. */
#include <stdio.h>
#include <string.h>

#include "drive_partitions.h"

static int failures = 0;

#define CHECK(expr)                                                 \
    do {                                                            \
        if (!(expr)) {                                              \
            fprintf(stderr, "FAIL line %d: %s\n", __LINE__, #expr); \
            failures++;                                             \
        }                                                           \
    } while (0)

/* A drive with two exFAT partitions (a small first one and a big second one), another drive, the
 * internal storage and a nullfs view of the first partition. */
static const drive_mount_t k_mounts[] = {
    {"/user", "ssd0.user", "bfs", 600, 500, 90},
    {"/mnt/usb0", "/dev/da1p1", "exfatfs", 206472192ull, 1536ull, 206470656ull},
    {"/mnt/sandbox/APP/usb0", "/mnt/usb0", "nullfs", 206472192ull, 1536ull, 206470656ull},
    {"/mnt/usb1", "/dev/da1p2", "exfatfs", 999960870912ull, 952259182592ull, 47701688320ull},
    {"/mnt/usb2", "/dev/da10p1", "exfatfs", 1000, 10, 990},
    {"/mnt/empty", "/dev/da1p3", "exfatfs", 0, 0, 0},
};
#define K_N ((int)(sizeof k_mounts / sizeof k_mounts[0]))

int main(void) {
    char buf[1024];

    /* Which mount belongs to which disk. */
    CHECK(drive_mount_on_device("/dev/da1", "/dev/da1"));
    CHECK(drive_mount_on_device("/dev/da1p2", "/dev/da1"));
    CHECK(drive_mount_on_device("/dev/da1s1", "/dev/da1"));
    CHECK(!drive_mount_on_device("/dev/da10p1", "/dev/da1"));
    CHECK(!drive_mount_on_device("/mnt/usb0", "/dev/da1"));
    CHECK(!drive_mount_on_device(NULL, "/dev/da1"));
    CHECK(!drive_mount_on_device("/dev/da1", ""));

    /* Every partition of the drive, in mount-table order; not the other drive, the nullfs view or an
     * empty filesystem. */
    {
        size_t end = drive_partitions_json(buf, sizeof buf, 0, k_mounts, K_N, "/dev/da1");
        const char *want =
            ",\"partitions\":["
            "{\"fs_total_bytes\":206472192,\"fs_used_bytes\":1536,\"fs_free_bytes\":206470656,"
            "\"mount_point\":\"/mnt/usb0\",\"mount_from\":\"/dev/da1p1\",\"fs_type\":\"exfatfs\"},"
            "{\"fs_total_bytes\":999960870912,\"fs_used_bytes\":952259182592,\"fs_free_bytes\":47701688320,"
            "\"mount_point\":\"/mnt/usb1\",\"mount_from\":\"/dev/da1p2\",\"fs_type\":\"exfatfs\"}]";
        CHECK(end == strlen(want) && strcmp(buf, want) == 0);
    }

    /* A drive with nothing mounted: an empty list. */
    {
        size_t end = drive_partitions_json(buf, sizeof buf, 0, k_mounts, K_N, "/dev/da3");
        CHECK(end == strlen(",\"partitions\":[]") && strcmp(buf, ",\"partitions\":[]") == 0);
    }

    /* Written after what is already there. */
    {
        strcpy(buf, "{\"device\":\"/dev/da10\"");
        size_t pos = strlen(buf);
        size_t end = drive_partitions_json(buf, sizeof buf, pos, k_mounts, K_N, "/dev/da10");
        CHECK(end > pos && strstr(buf, "{\"device\":\"/dev/da10\",\"partitions\":[{") == buf &&
              strstr(buf, "\"/dev/da10p1\"") != NULL && buf[end - 1] == ']');
    }

    /* A quote or a backslash in a mount point cannot break the reply. */
    {
        drive_mount_t odd = {"/mnt/a\"b\\c", "/dev/da2p1", "exfatfs", 10, 1, 9};
        drive_partitions_json(buf, sizeof buf, 0, &odd, 1, "/dev/da2");
        CHECK(strstr(buf, "\"mount_point\":\"/mnt/a\\\"b\\\\c\"") != NULL);
    }

    /* All or nothing: a list that does not fit leaves the buffer as it was at pos, at any size. */
    {
        size_t full = drive_partitions_json(buf, sizeof buf, 0, k_mounts, K_N, "/dev/da1");
        for (size_t cap = 1; cap <= full + 1; cap++) {
            char small[1024];
            memset(small, 'x', sizeof small);
            size_t end = drive_partitions_json(small, cap, 0, k_mounts, K_N, "/dev/da1");
            if (cap <= full) {
                CHECK(end == 0 && small[0] == '\0');
            } else {
                CHECK(end == full && strcmp(small, buf) == 0);
            }
        }
    }

    if (failures) {
        fprintf(stderr, "%d failure(s)\n", failures);
        return 1;
    }
    printf("drive_partitions selftest: ok\n");
    return 0;
}
