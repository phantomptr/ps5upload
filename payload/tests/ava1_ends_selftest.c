/* Host self-test for the ring of AVA1 connection ends a bug report reads (src/ava1_ends.c, #986). */
#include "ava1_ends.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static int failures;
#define CHECK(c)                                                         \
    do {                                                                 \
        if (!(c)) {                                                      \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #c); \
            failures++;                                                  \
        }                                                                \
    } while (0)

static char text[AVA1_ENDS_KEEP * AVA1_ENDS_LINE + 1];

static size_t slurp(const char *path, char *out, size_t cap) {
    FILE *f = fopen(path, "rb");
    size_t n;
    if (!f) return 0;
    n = fread(out, 1, cap - 1, f);
    fclose(f);
    out[n] = '\0';
    return n;
}

static unsigned count_lines(const char *s) {
    unsigned n = 0;
    for (; *s; s++)
        if (*s == '\n') n++;
    return n;
}

int main(void) {
    char dir[] = "/tmp/ps5upload-ava1-ends-XXXXXX";
    char path[256], line[64], tmp[300];
    static char file[sizeof text * 2];
    unsigned i;
    if (!mkdtemp(dir)) {
        perror("mkdtemp");
        return 1;
    }
    snprintf(path, sizeof path, "%s/ava1_ends.log", dir);

    /* No file yet: an empty ring, and the first end creates the file. */
    ava1_ends_open(path);
    CHECK(ava1_ends_text(text, sizeof text) == 0);
    ava1_ends_add("sid=0000000000000001 lane=0 reason=peer-bye");
    CHECK(slurp(path, file, sizeof file) > 0);
    CHECK(count_lines(file) == 1);
    /* Stamped with the UTC time, then the record as given. */
    CHECK(file[4] == '-' && file[10] == 'T' && file[19] == 'Z' && file[20] == ' ');
    CHECK(strstr(file, " sid=0000000000000001 lane=0 reason=peer-bye\n") != NULL);

    /* Past AVA1_ENDS_KEEP the oldest go: the file holds the newest 50, oldest first. */
    for (i = 2; i <= 60; i++) {
        snprintf(line, sizeof line, "end %u", i);
        ava1_ends_add(line);
    }
    slurp(path, file, sizeof file);
    CHECK(count_lines(file) == AVA1_ENDS_KEEP);
    CHECK(strstr(file, " end 10\n") == NULL);
    CHECK(strstr(file, " end 11\n") != NULL);
    CHECK(strstr(file, " end 11\n") < strstr(file, " end 60\n"));
    CHECK(ava1_ends_text(text, sizeof text) == strlen(file) && strcmp(text, file) == 0);
    /* No temporary file is left beside it. */
    snprintf(tmp, sizeof tmp, "%s.tmp", path);
    CHECK(access(tmp, F_OK) != 0);

    /* A restart of the helper keeps what the file had, and goes on from there. */
    ava1_ends_open(path);
    CHECK(ava1_ends_text(text, sizeof text) == strlen(file) && strcmp(text, file) == 0);
    ava1_ends_add("end 61");
    slurp(path, file, sizeof file);
    CHECK(count_lines(file) == AVA1_ENDS_KEEP);
    CHECK(strstr(file, " end 11\n") == NULL);
    CHECK(strstr(file, " end 61\n") != NULL);

    /* A record cannot become two lines, and a long one is cut to fit. */
    ava1_ends_add("first half\nreason=forged");
    {
        static char big[AVA1_ENDS_LINE * 2];
        memset(big, 'x', sizeof big - 1);
        big[sizeof big - 1] = '\0';
        ava1_ends_add(big);
    }
    slurp(path, file, sizeof file);
    CHECK(count_lines(file) == AVA1_ENDS_KEEP);
    CHECK(strstr(file, "first half\n") != NULL);
    CHECK(strstr(file, "reason=forged") == NULL);
    {
        const char *p = file;
        size_t longest = 0;
        while (*p) {
            const char *nl = strchr(p, '\n');
            size_t len = nl ? (size_t)(nl - p) : strlen(p);
            if (len > longest) longest = len;
            p += len + (nl ? 1 : 0);
        }
        CHECK(longest == AVA1_ENDS_LINE - 1); /* the long one, cut (time stamp included) */
        CHECK(strstr(file, "xxxxxxxxxx\n") != NULL);
    }

    /* Held (the console goes to rest, #1454): in memory only; written once when let go, and not at all
     * when nothing came. */
    {
        struct stat was, st;
        CHECK(stat(path, &was) == 0);
        ava1_ends_hold(1);
        ava1_ends_hold(0);
        CHECK(stat(path, &st) == 0 && st.st_ino == was.st_ino);
        ava1_ends_hold(1);
        ava1_ends_add("while held 1");
        ava1_ends_add("while held 2");
        slurp(path, file, sizeof file);
        CHECK(strstr(file, "while held") == NULL && stat(path, &st) == 0 && st.st_ino == was.st_ino);
        CHECK(ava1_ends_text(text, sizeof text) > 0 && strstr(text, "while held 2") != NULL);
        ava1_ends_hold(0);
        slurp(path, file, sizeof file);
        CHECK(strstr(file, "while held 1") != NULL && strstr(file, "while held 1") < strstr(file, "while held 2"));
    }

    /* A file that cannot be written (its folder is gone) changes nothing in memory. */
    unlink(path);
    rmdir(dir);
    ava1_ends_add("after the folder went");
    CHECK(access(path, F_OK) != 0);
    ava1_ends_text(text, sizeof text);
    CHECK(strstr(text, " after the folder went\n") != NULL);

    /* No path: memory only. */
    ava1_ends_open(NULL);
    CHECK(ava1_ends_text(text, sizeof text) == 0);
    ava1_ends_add("kept in memory");
    CHECK(ava1_ends_text(text, sizeof text) > 0);

    if (failures) {
        fprintf(stderr, "%d failure(s)\n", failures);
        return 1;
    }
    printf("ava1_ends: ok\n");
    return 0;
}
