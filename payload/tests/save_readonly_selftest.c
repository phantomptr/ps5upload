/* save_readonly.c: a save opened read-only is closed without touching the real save folder
 * (#1186). Host build: a fake save folder and a fake copy folder in a temp directory. */
#include "save_readonly.h"

#include <dirent.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <unistd.h>

static int g_fail;
static void check(int ok, const char *what) {
    if (!ok) {
        fprintf(stderr, "FAIL: %s\n", what);
        g_fail = 1;
    }
}

static void put(const char *path, const char *text) {
    FILE *f = fopen(path, "wb");
    if (!f) {
        perror(path);
        exit(2);
    }
    fputs(text, f);
    fclose(f);
}

static int exists(const char *path) {
    struct stat st;
    return lstat(path, &st) == 0;
}

/* Sets a file's (and a folder's) times to a fixed past moment, so any change shows. */
static void age(const char *path) {
    struct timeval tv[2] = {{1000000000, 0}, {1000000000, 0}};
    if (utimes(path, tv) != 0) {
        perror(path);
        exit(2);
    }
}

typedef struct {
    char names[8][64];
    struct stat st[8];
    int n;
    struct stat dir;
} snap_t;

/* Every entry of `dir` with its stat, and the folder's own. */
static void snap(const char *dir, snap_t *s) {
    memset(s, 0, sizeof *s);
    if (stat(dir, &s->dir) != 0) exit(2);
    DIR *d = opendir(dir);
    if (!d) exit(2);
    struct dirent *de;
    while ((de = readdir(d)) != NULL && s->n < 8) {
        if (strcmp(de->d_name, ".") == 0 || strcmp(de->d_name, "..") == 0) continue;
        char p[1400];
        if (strlen(de->d_name) >= sizeof s->names[0]) exit(2);
        memcpy(s->names[s->n], de->d_name, strlen(de->d_name) + 1);
        if (snprintf(p, sizeof p, "%s/%s", dir, de->d_name) >= (int)sizeof p) exit(2);
        if (lstat(p, &s->st[s->n]) != 0) exit(2);
        s->n++;
    }
    closedir(d);
}

static int same(const snap_t *a, const snap_t *b) {
    if (a->n != b->n || a->dir.st_mtime != b->dir.st_mtime || a->dir.st_ino != b->dir.st_ino) return 0;
    for (int i = 0; i < a->n; i++) {
        int found = 0;
        for (int j = 0; j < b->n; j++) {
            if (strcmp(a->names[i], b->names[j]) != 0) continue;
            found = a->st[i].st_ino == b->st[j].st_ino && a->st[i].st_size == b->st[j].st_size &&
                    a->st[i].st_mtime == b->st[j].st_mtime;
        }
        if (!found) return 0;
    }
    return 1;
}

int main(void) {
    /* The mode after an open: edit always wins. */
    check(save_ro_after_open(0, 0, 1) == 1, "a fresh read-only open is read-only");
    check(save_ro_after_open(0, 1, 0) == 0, "a fresh open to edit is not read-only");
    check(save_ro_after_open(0, 0, 0) == 0, "an old client (no read_only) keeps write-back");
    check(save_ro_after_open(1, 0, 1) == 0, "a read-only open of a save open to edit keeps its write-back");
    check(save_ro_after_open(1, 1, 0) == 0, "an open to edit of a save open read-only gets write-back");
    check(save_ro_after_open(1, 1, 1) == 1, "read-only stays read-only");

    const char *tmp = getenv("TMPDIR");
    char root[600];
    snprintf(root, sizeof root, "%s/ps5up-save-ro-XXXXXX", tmp && tmp[0] ? tmp : "/tmp");
    if (!mkdtemp(root)) {
        perror("mkdtemp");
        return 2;
    }
    char save[1100], copies[1100], image[1200], key[1200], copy[1200], copy_key[1200], p[1200];
    snprintf(save, sizeof save, "%s/savedata/CUSA00001", root);
    snprintf(copies, sizeof copies, "%s/save_open", root);
    snprintf(p, sizeof p, "%s/savedata", root);
    mkdir(p, 0755);
    mkdir(save, 0755);
    mkdir(copies, 0755);
    snprintf(image, sizeof image, "%s/sdimg_SAVEDATA00", save);
    snprintf(key, sizeof key, "%s/SAVEDATA00.bin", save);
    snprintf(copy, sizeof copy, "%s/sdimg_SAVEDATA00", copies);
    snprintf(copy_key, sizeof copy_key, "%s/SAVEDATA00.bin", copies);
    put(image, "real image");
    put(key, "real key");
    /* The copy, as the mount leaves it: changed by the mount itself. */
    put(copy, "real image, touched by the mount");
    put(copy_key, "real key");
    age(image);
    age(key);
    age(save);
    snap_t before, after;
    snap(save, &before);

    check(save_ro_discard(copies, copy, copy_key) == 0, "the read-only copy is discarded");
    check(!exists(copy) && !exists(copy_key), "the copy and its key are gone");
    snap(save, &after);
    check(same(&before, &after), "the save folder is untouched: same files, same times");

    /* Again (a retried close): nothing there is not an error. */
    check(save_ro_discard(copies, copy, "") == 0, "a copy already gone is fine");

    /* Never anything outside the copy folder, whatever the state says. */
    check(save_ro_discard(copies, image, "") != 0, "a real save image is refused");
    check(save_ro_discard(copies, copy, key) != 0, "a real key is refused");
    snprintf(p, sizeof p, "%s/../savedata/CUSA00001/sdimg_SAVEDATA00", copies);
    check(save_ro_discard(copies, p, "") != 0, "a path climbing out of the copy folder is refused");
    snprintf(p, sizeof p, "%s_x/sdimg_SAVEDATA00", copies);
    check(save_ro_discard(copies, p, "") != 0, "a sibling folder with the same prefix is refused");
    snprintf(p, sizeof p, "%s/", copies);
    check(save_ro_discard(copies, p, "") != 0, "the copy folder itself is refused");
    check(save_ro_discard("", copy, "") != 0, "no copy folder: refused");
    snap(save, &after);
    check(exists(image) && exists(key) && same(&before, &after), "the save is still all there");

    unlink(image);
    unlink(key);
    rmdir(save);
    snprintf(p, sizeof p, "%s/savedata", root);
    rmdir(p);
    rmdir(copies);
    rmdir(root);
    if (g_fail) return 1;
    printf("save read-only close: ok\n");
    return 0;
}
