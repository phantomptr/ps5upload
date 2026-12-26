#include "file_compare.h"

#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define CMP_CHUNK (1u << 20)

/* Reads up to n bytes, retrying short reads; how many it got, or -1. */
static ssize_t read_full(int fd, unsigned char *buf, size_t n) {
    size_t got = 0;
    while (got < n) {
        ssize_t r = read(fd, buf + got, n - got);
        if (r < 0) return -1;
        if (r == 0) break;
        got += (size_t)r;
    }
    return (ssize_t)got;
}

int file_contents_differ(const char *a, const char *b) {
    struct stat sa, sb;
    /* Sizes from the open files, so they are the files that are then read. */
    int fa = open(a, O_RDONLY), fb = fa >= 0 ? open(b, O_RDONLY) : -1;
    unsigned char *ba = NULL, *bb = NULL;
    int rc = -1;
    if (fa < 0 || fb < 0 || fstat(fa, &sa) != 0 || fstat(fb, &sb) != 0) goto done;
    if (sa.st_size != sb.st_size) {
        rc = 1;
        goto done;
    }
    ba = malloc(CMP_CHUNK);
    bb = malloc(CMP_CHUNK);
    if (!ba || !bb) goto done;
    for (;;) {
        ssize_t ra = read_full(fa, ba, CMP_CHUNK), rb = read_full(fb, bb, CMP_CHUNK);
        if (ra < 0 || rb < 0) goto done;
        if (ra != rb || memcmp(ba, bb, (size_t)ra) != 0) {
            rc = 1;
            goto done;
        }
        if (ra == 0) {
            rc = 0;
            goto done;
        }
    }
done:
    if (fa >= 0) close(fa);
    if (fb >= 0) close(fb);
    free(ba);
    free(bb);
    return rc;
}

int keep_aside(const char *path, char *kept, size_t kept_sz) {
    if (!kept || kept_sz == 0) return -1;
    for (int i = 1; i <= 99; i++) {
        int n = i == 1 ? snprintf(kept, kept_sz, "%s.unsaved", path)
                       : snprintf(kept, kept_sz, "%s.%d.unsaved", path, i);
        if (n < 0 || (size_t)n >= kept_sz) break;
        struct stat st;
        if (lstat(kept, &st) == 0) continue;
        if (rename(path, kept) == 0) return 0;
        break;
    }
    snprintf(kept, kept_sz, "%s", path);
    return -1;
}

int save_copy_may_be_edited(const char *copy, const char *image, time_t mtime, off_t size) {
    struct stat st;
    if (stat(copy, &st) != 0 || st.st_mtime != mtime || st.st_size != size) return 1;
    return file_contents_differ(copy, image) != 0;
}
