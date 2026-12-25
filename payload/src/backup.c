/* ps5upload — tag-based backup & restore. See backup.h.
 *
 * Design: snapshots live at /data/ps5upload/backups/<tag>/<unix_ts>/.
 * Each snapshot has a .manifest file (basename \t original_path per line)
 * and flattened copies of the backed-up files. Restore reads .manifest
 * and copies each file back to its original path. */

#include "backup.h"
#include "atomic_file.h"
#include "fs_jobs.h"
#include "mgmt_rpc.h" /* mgmt_op_cancelled / mgmt_op_progress: no-ops outside a job.run operation */
#include "runtime.h"

#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

#ifndef BACKUPS_ROOT
#define BACKUPS_ROOT          "/data/ps5upload/backups"
#endif
/* The Backup screen says so too (SNAPSHOTS_KEPT_PER_NAME). */
#define BACKUPS_KEEP_PER_TAG  5

static pthread_mutex_t g_backup_lock = PTHREAD_MUTEX_INITIALIZER;

/* The folder of the snapshot being taken (under g_backup_lock). */
static char  g_last_path[1024] = "";

static int mkpath_p(const char *path) {
    char tmp[1024];
    size_t len = strnlen(path, sizeof(tmp));
    if (len >= sizeof(tmp)) return -1;
    memcpy(tmp, path, len + 1);
    for (char *p = tmp + 1; *p; p++) {
        if (*p == '/') {
            *p = 0;
            mkdir(tmp, 0777);
            *p = '/';
        }
    }
    return mkdir(tmp, 0777);
}

static int bk_cancelled(void *arg) {
    (void)arg;
    return mgmt_op_cancelled();
}
static void bk_block(void *arg, uint64_t bytes) {
    (void)arg;
    mgmt_op_progress(0, bytes);
}

/* 0, -1, or BACKUP_CANCELLED. The destination is written through a temporary file in its own
 * folder and renamed into place only when complete (fsjobs.c fsj_copy_atomic): a restore that
 * fails or is cancelled halfway leaves the user's live file as it was, never truncated. */
static int copy_file(const char *src, const char *dst) {
    /* Defense-in-depth: every write destination must be inside the
     * writable-roots allowlist. The restore path already validates the
     * manifest's "original" field before calling us, but this catches
     * any future caller that forgets. Backup snapshot dirs are always
     * under /data/ps5upload/backups/ which passes is_path_allowed. */
    if (!is_path_allowed(dst)) return -1;
    char parent[1024];
    snprintf(parent, sizeof(parent), "%s", dst);
    char *slash = strrchr(parent, '/');
    if (slash) {
        *slash = 0;
        mkpath_p(parent);
    }
    fsj_hooks_t h = { bk_cancelled, bk_block, NULL, NULL };
    int rc = fsj_copy_atomic(src, dst, &h);
    return rc == -2 ? BACKUP_CANCELLED : rc;
}

/* A NEW, empty folder for one snapshot of `tag`: <root>/<tag>/<seconds>, or NULL.
 *
 * It must be one this call MADE. Snapshots are named by the second, so two of one tag inside a
 * second were given the same folder (mkdir -p does not mind one that exists): the second wrote
 * into the first, and when the second was cancelled or copied nothing, the clean-up removed the
 * folder — the first snapshot with it. So the name is tried with a plain mkdir and, while it is
 * taken, the next second is tried: the folder that comes back did not exist before, and deleting
 * it can only delete this snapshot. */
#define SNAPSHOT_NAME_TRIES 120
static const char *snapshot_dir_new(const char *tag) {
    char tagdir[640];
    long long stamp = (long long)time(NULL);
    snprintf(tagdir, sizeof(tagdir), "%s/%s", BACKUPS_ROOT, tag);
    mkpath_p(tagdir);
    for (int i = 0; i < SNAPSHOT_NAME_TRIES; i++) {
        int n = snprintf(g_last_path, sizeof(g_last_path), "%s/%lld", tagdir, stamp + i);
        if (n < 0 || (size_t)n >= sizeof(g_last_path)) return NULL;
        if (mkdir(g_last_path, 0777) == 0) return g_last_path;
        if (errno != EEXIST) return NULL;
    }
    return NULL;
}

/* 0, or -1 when the line is not in the manifest (a restore then does not know the file). A line cut
 * short by a full drive is taken out again, or the next one would be read as part of it. */
static int manifest_append(const char *snap_dir, const char *snap_basename,
                           const char *original) {
    char mpath[1024];
    struct stat st;
    snprintf(mpath, sizeof(mpath), "%s/.manifest", snap_dir);
    FILE *f = state_file_fopen(mpath, "a", STATE_FILE_MODE);
    if (!f) return -1;
    int sized = fstat(fileno(f), &st) == 0;
    int ok = fprintf(f, "%s\t%s\n", snap_basename, original) > 0;
    if (fclose(f) != 0) ok = 0;
    if (!ok && sized) {
        int fd = open(mpath, O_WRONLY | O_NOFOLLOW);
        if (fd >= 0) {
            if (ftruncate(fd, st.st_size) != 0) fprintf(stderr, "backup: %s has a cut line\n", mpath);
            close(fd);
        }
    }
    return ok ? 0 : -1;
}

/* In a snapshot from its start until everything is copied: it stays in one that is incomplete, also
 * when the helper ends in the middle of it. Snapshots made before it existed have none. */
#define SNAPSHOT_MARK ".incomplete"

static int snapshot_incomplete(const char *snap_dir) {
    char p[1100];
    struct stat st;
    snprintf(p, sizeof(p), "%s/%s", snap_dir, SNAPSHOT_MARK);
    return lstat(p, &st) == 0;
}

static void flatten_path(const char *src, char *out, size_t out_size) {
    const char *p = src;
    while (*p == '/') p++;
    size_t i = 0;
    while (*p && i < out_size - 1) {
        out[i++] = (*p == '/') ? '_' : *p;
        p++;
    }
    out[i] = 0;
}

/* A flattened name longer than this is cut to its tail: a file name over 255 bytes cannot be
 * created at all, so a file deep in a tree was left out of its snapshot without a word. */
#define BACKUP_FLAT_MAX 200
#define BACKUP_NAME_TRIES 100000

/* The name `src` is kept under in the snapshot folder (`flat`) and that file's path (`dst`); 0, or
 * -1 when the file cannot be kept (then it is left out, as one that failed to copy is).
 *
 * The name must be one no earlier file of this snapshot has. Flattening is not one-to-one
 * ("a/b_c" and "a_b/c" are both "a_b_c", and so are two long paths cut to one tail): the second
 * file was copied over the first, and a restore put the second file's bytes at BOTH original
 * paths. The snapshot folder starts empty, so a name that exists there is another file's, and
 * "~<n>" is added until the name is free. Restore reads the name from the manifest, so snapshots
 * made before this still restore.
 *
 * The manifest is one "name<TAB>path" line per file: a path with a line break in it cannot be
 * written there (its first half would be restored as if it were the whole path), so it is left out. */
static int snapshot_name_for(const char *snap_dir, const char *src, char *flat, size_t flat_sz,
                             char *dst, size_t dst_sz) {
    char full[1024];
    const char *base = full;
    size_t len;
    struct stat st;
    if (strchr(src, '\n') || strchr(src, '\r')) return -1;
    flatten_path(src, full, sizeof(full));
    for (char *c = full; *c; c++)
        if (*c == '\t') *c = '_'; /* the first tab of a manifest line ends the name */
    len = strlen(full);
    if (len == 0) return -1;
    if (len > BACKUP_FLAT_MAX) base = full + (len - BACKUP_FLAT_MAX);
    for (int k = 0; k < BACKUP_NAME_TRIES; k++) {
        int n = k == 0 ? snprintf(flat, flat_sz, "%s", base) : snprintf(flat, flat_sz, "%s~%d", base, k);
        if (n < 0 || (size_t)n >= flat_sz) return -1;
        n = snprintf(dst, dst_sz, "%s/%s", snap_dir, flat);
        if (n < 0 || (size_t)n >= dst_sz) return -1;
        if (lstat(dst, &st) != 0) return errno == ENOENT ? 0 : -1;
    }
    return -1;
}

/* One file of the source. What is gone by now (a game tidying up while it runs) is not a failure. */
static void snapshot_file(const char *snap_dir, const char *src, int *file_count, int *failed) {
    char flat[512];
    char dst[1024];
    struct stat st;
    if (snapshot_name_for(snap_dir, src, flat, sizeof(flat), dst, sizeof(dst)) != 0) {
        (*failed)++;
        return;
    }
    int rc = copy_file(src, dst);
    if (rc == 0 && manifest_append(snap_dir, flat, src) == 0) {
        (*file_count)++;
        mgmt_op_progress(1, 0);
    } else if (rc != BACKUP_CANCELLED && (rc == 0 || lstat(src, &st) == 0 || errno != ENOENT)) {
        fprintf(stderr, "backup: could not copy %s\n", src);
        (*failed)++;
    }
}

static int snapshot_tree_inner(const char *snap_dir, const char *src,
                               int depth, int *file_count, int *failed) {
    DIR *d = depth > 8 ? NULL : opendir(src);
    if (!d) {
        if (depth > 8 || errno != ENOENT) (*failed)++;
        return -1;
    }
    struct dirent *e;
    while ((e = readdir(d))) {
        if (mgmt_op_cancelled()) break;
        if (strcmp(e->d_name, ".") == 0 || strcmp(e->d_name, "..") == 0)
            continue;
        char child[1024];
        if (snprintf(child, sizeof(child), "%s/%s", src, e->d_name)
            >= (int)sizeof(child)) {
            (*failed)++;
            continue;
        }
        struct stat st;
        if (lstat(child, &st) != 0) {
            if (errno != ENOENT) (*failed)++;
            continue;
        }
        if (S_ISLNK(st.st_mode)) continue;
        if (S_ISDIR(st.st_mode)) {
            snapshot_tree_inner(snap_dir, child, depth + 1, file_count, failed);
        } else if (S_ISREG(st.st_mode)) {
            snapshot_file(snap_dir, child, file_count, failed);
        }
    }
    closedir(d);
    return 0;
}

int backup_validate_tag(const char *tag) {
    if (!tag || !tag[0]) return -1;
    size_t len = strlen(tag);
    if (len > 32) return -1;
    for (size_t i = 0; i < len; i++) {
        char c = tag[i];
        if (!(isalnum((unsigned char)c) || c == '-' || c == '_'))
            return -1;
    }
    return 0;
}

static int rm_rf(const char *path);

/* 1 when `s` is what a snapshot folder is named: a Unix time. */
static int is_snapshot_name(const char *s) {
    size_t i;
    for (i = 0; s[i]; i++)
        if (s[i] < '0' || s[i] > '9') return 0;
    return i > 0 && i <= 19;
}

/* Keeps the newest BACKUPS_KEEP_PER_TAG snapshots of a tag, deleting incomplete ones first, then the
 * oldest; the one just made always stays, whatever the clock says of it. After an incomplete one
 * (`partial_only`) the same for the incomplete ones alone: no complete one goes for it, and a folder
 * that can never be copied whole does not fill the drive. Caller holds g_backup_lock. */
static void prune_snapshots(const char *tag, const char *keep_path, int partial_only) {
    char tagdir[640], victim[1024];
    snprintf(tagdir, sizeof(tagdir), "%s/%s", BACKUPS_ROOT, tag);
    for (;;) {
        DIR *d = opendir(tagdir);
        struct dirent *e;
        long long oldest = 0;
        int count = 0, have = 0, victim_partial = 0;
        if (!d) return;
        while ((e = readdir(d))) {
            char path[1024];
            struct stat st;
            long long ts;
            if (!is_snapshot_name(e->d_name)) continue;
            snprintf(path, sizeof(path), "%s/%s", tagdir, e->d_name);
            if (stat(path, &st) != 0 || !S_ISDIR(st.st_mode)) continue;
            int partial = snapshot_incomplete(path);
            if (partial_only && !partial) continue;
            count++;
            if (strcmp(path, keep_path) == 0) continue;
            ts = atoll(e->d_name);
            if (!have || partial > victim_partial || (partial == victim_partial && ts < oldest)) {
                oldest = ts;
                victim_partial = partial;
                have = 1;
            }
        }
        closedir(d);
        if (count <= BACKUPS_KEEP_PER_TAG || !have) return;
        snprintf(victim, sizeof(victim), "%s/%lld", tagdir, oldest);
        /* One that cannot be deleted would come round again for ever. */
        if (rm_rf(victim) != 0) {
            fprintf(stderr, "backup: could not delete the old snapshot %s\n", victim);
            return;
        }
    }
}

int backup_snapshot(const char *tag, const char *src_path,
                    int64_t *out_timestamp, int *out_files,
                    uint64_t *out_bytes) {
    return backup_snapshot_ex(tag, src_path, out_timestamp, out_files, out_bytes, NULL);
}

int backup_snapshot_ex(const char *tag, const char *src_path,
                       int64_t *out_timestamp, int *out_files,
                       uint64_t *out_bytes, int *out_failed) {
    if (out_failed) *out_failed = 0;
    if (backup_validate_tag(tag) != 0) return -1;
    struct stat st;
    if (stat(src_path, &st) != 0) return -1;

    pthread_mutex_lock(&g_backup_lock);
    /* Each snapshot gets a folder of its own, made here (snapshot_dir_new). */
    const char *snap = snapshot_dir_new(tag);
    int file_count = 0, failed = 0;
    char mark[1100];
    if (!snap) {
        pthread_mutex_unlock(&g_backup_lock);
        return -1;
    }
    snprintf(mark, sizeof(mark), "%s/%s", snap, SNAPSHOT_MARK);
    int mfd = state_file_open_fd(mark, O_WRONLY, STATE_FILE_MODE);
    if (mfd >= 0) close(mfd);

    if (S_ISDIR(st.st_mode)) {
        snapshot_tree_inner(snap, src_path, 0, &file_count, &failed);
    } else if (S_ISREG(st.st_mode)) {
        snapshot_file(snap, src_path, &file_count, &failed);
    }

    /* job.cancel arrived: a half snapshot is worse than none, so it goes, and the caller
     * answers "cancelled" rather than "nothing to back up". */
    if (mgmt_op_cancelled()) {
        char tagdir[640];
        rm_rf(snap);
        snprintf(tagdir, sizeof(tagdir), "%s/%s", BACKUPS_ROOT, tag);
        rmdir(tagdir);
        pthread_mutex_unlock(&g_backup_lock);
        return BACKUP_CANCELLED;
    }

    /* Compute total bytes of the snapshot dir. */
    uint64_t total_bytes = 0;
    DIR *sd = opendir(snap);
    if (sd) {
        struct dirent *fe;
        while ((fe = readdir(sd))) {
            if (fe->d_name[0] == '.') continue;
            char fp[1024];
            snprintf(fp, sizeof(fp), "%s/%s", snap, fe->d_name);
            struct stat fs;
            if (stat(fp, &fs) == 0) total_bytes += (uint64_t)fs.st_size;
        }
        closedir(sd);
    }

    /* Extract timestamp from the path. */
    const char *base = strrchr(snap, '/');
    int64_t ts = base ? strtoll(base + 1, NULL, 10) : 0;

    if (out_timestamp) *out_timestamp = ts;
    if (out_files) *out_files = file_count;
    if (out_bytes) *out_bytes = total_bytes;
    if (out_failed) *out_failed = failed;

    /* Nothing was copied (an empty save, or a source that vanished): the
     * directory snapshot_dir_new made is removed, or it showed up in the
     * backup list as a 0-file "snapshot" of a backup that failed. */
    if (file_count == 0) {
        rm_rf(snap);
        char tagdir[640];
        snprintf(tagdir, sizeof(tagdir), "%s/%s", BACKUPS_ROOT, tag);
        rmdir(tagdir); /* only succeeds if now empty */
    } else if (failed == 0) {
        (void)unlink(mark);
        prune_snapshots(tag, snap, 0);
    } else {
        prune_snapshots(tag, snap, 1);
    }

    pthread_mutex_unlock(&g_backup_lock);
    return file_count == 0 ? -1 : failed ? BACKUP_INCOMPLETE : 0;
}

int backup_snapshot_reply(char *out, size_t cap, const char *tag_json, int rc, int64_t timestamp,
                          int files, uint64_t bytes, int failed) {
    char err[256] = "";
    if (rc == BACKUP_INCOMPLETE)
        snprintf(err, sizeof err,
                 "incomplete: %d file(s) or folder(s) could not be copied, %d file(s) were. What was "
                 "copied is kept, and no complete snapshot was deleted", failed, files);
    else if (rc != 0 && failed > 0)
        snprintf(err, sizeof err, "nothing could be copied: %d file(s) or folder(s) failed", failed);
    else if (rc != 0)
        snprintf(err, sizeof err, "snapshot failed (source not found or empty)");
    return snprintf(out, cap,
                    "{\"ok\":%s,\"tag\":\"%s\",\"timestamp\":%lld,\"files\":%d,\"bytes\":%llu,"
                    "\"failed\":%d,\"partial\":%s,\"err\":\"%s\"}",
                    rc == 0 ? "true" : "false", tag_json ? tag_json : "", (long long)timestamp, files,
                    (unsigned long long)bytes, failed, rc == BACKUP_INCOMPLETE ? "true" : "false", err);
}

int backup_list(const char *tag_filter, char *buf, size_t cap,
                size_t *written) {
    /* Entries are composed apart and added only when they fit whole, leaving room for the tail, so
     * a full buffer means fewer entries: never a reply longer than the buffer. */
    static const char head[] = "{\"snapshots\":[", tail[] = "]}";
    size_t n = 0;
    int wrote_one = 0, full = 0;
    if (cap < sizeof(head) + sizeof(tail)) {
        if (written) *written = 0;
        return -1;
    }
    pthread_mutex_lock(&g_backup_lock);
    memcpy(buf, head, sizeof(head) - 1);
    n = sizeof(head) - 1;

    DIR *root = opendir(BACKUPS_ROOT);
    if (root) {
        struct dirent *te;
        while (!full && (te = readdir(root))) {
            /* Only what a snapshot can be named. Any other folder here is not ours: no call can
             * restore or delete it, and its name need not be short or fit in JSON. */
            if (backup_validate_tag(te->d_name) != 0) continue;
            if (tag_filter && tag_filter[0] &&
                strcmp(te->d_name, tag_filter) != 0)
                continue;
            char tagdir[512];
            snprintf(tagdir, sizeof(tagdir), "%s/%s", BACKUPS_ROOT,
                     te->d_name);
            struct stat ts;
            if (stat(tagdir, &ts) != 0 || !S_ISDIR(ts.st_mode)) continue;

            DIR *td = opendir(tagdir);
            if (!td) continue;
            struct dirent *se;
            while (!full && (se = readdir(td))) {
                if (!is_snapshot_name(se->d_name)) continue;
                char snapdir[768];
                snprintf(snapdir, sizeof(snapdir), "%s/%s", tagdir,
                         se->d_name);
                struct stat ss;
                if (stat(snapdir, &ss) != 0 || !S_ISDIR(ss.st_mode))
                    continue;
                /* Count manifest lines (a line longer than the buffer still counts once). */
                int files = 0;
                uint64_t bytes = 0;
                char mpath[900];
                snprintf(mpath, sizeof(mpath), "%s/.manifest", snapdir);
                FILE *mf = fopen(mpath, "r");
                if (mf) {
                    char ln[512];
                    while (fgets(ln, sizeof(ln), mf)) {
                        size_t L = strlen(ln);
                        if (L && ln[L - 1] == '\n') files++;
                    }
                    fclose(mf);
                }
                /* Sum file sizes. */
                DIR *sd = opendir(snapdir);
                if (sd) {
                    struct dirent *fe;
                    while ((fe = readdir(sd))) {
                        if (fe->d_name[0] == '.') continue;
                        char fp[1024];
                        snprintf(fp, sizeof(fp), "%s/%s", snapdir,
                                 fe->d_name);
                        struct stat fs;
                        if (stat(fp, &fs) == 0)
                            bytes += (uint64_t)fs.st_size;
                    }
                    closedir(sd);
                }
                char ent[192];
                int len = snprintf(ent, sizeof(ent),
                    "%s{\"tag\":\"%s\",\"timestamp\":%lld,\"files\":%d,"
                    "\"bytes\":%llu%s}",
                    wrote_one ? "," : "", te->d_name,
                    (long long)atoll(se->d_name),
                    files, (unsigned long long)bytes,
                    snapshot_incomplete(snapdir) ? ",\"partial\":true" : "");
                if (len < 0 || (size_t)len >= sizeof(ent) ||
                    n + (size_t)len + sizeof(tail) > cap) {
                    full = 1;
                    break;
                }
                memcpy(buf + n, ent, (size_t)len);
                n += (size_t)len;
                wrote_one = 1;
            }
            closedir(td);
        }
        closedir(root);
    }
    memcpy(buf + n, tail, sizeof(tail)); /* with its NUL; the check above left the room */
    n += sizeof(tail) - 1;
    if (written) *written = n;
    pthread_mutex_unlock(&g_backup_lock);
    return 0;
}

/* Every line that is not blank is counted once in `c`: restored, skipped or failed. A restore that
 * restored none of them must not read as a success (backup_restore_reply). */
static int restore_from_manifest(const char *snap_dir, backup_restore_counts_t *c) {
    char mpath[1024];
    snprintf(mpath, sizeof(mpath), "%s/.manifest", snap_dir);
    FILE *f = fopen(mpath, "r");
    if (!f) return -1;
    /* A line is a name (up to 511 bytes in older snapshots), a tab and a path (up to 1023): longer
     * than the 1100 bytes this buffer was. A longer line came back from fgets in two pieces, and
     * the first piece, name and a path cut short, was restored: the file's bytes written to a path
     * that is not the file's. So: room for every line a snapshot can hold (heap, not a worker's
     * stack), and a line that still does not fit is skipped whole, never used in part. */
    enum { LINE_CAP = 4096 };
    char *line = malloc(LINE_CAP);
    if (!line) {
        fclose(f);
        return -1;
    }
    while (fgets(line, LINE_CAP, f)) {
        size_t L = strlen(line);
        if (L == LINE_CAP - 1 && line[L - 1] != '\n') {
            int ch;
            while ((ch = fgetc(f)) != EOF && ch != '\n') {}
            c->skipped++;
            continue;
        }
        while (L > 0 && (line[L - 1] == '\n' || line[L - 1] == '\r'))
            line[--L] = 0;
        if (L == 0) continue;
        char *tab = strchr(line, '\t');
        if (!tab) {
            c->skipped++;
            continue;
        }
        *tab = 0;
        const char *snap_basename = line;
        const char *original = tab + 1;
        /* CWE-59 path traversal guard: reject manifests whose "original"
         * field escapes the writable-roots allowlist. A hostile or hand-
         * edited manifest could name e.g. /system_ex/something or use
         * ../ components to write outside the intended game-data area.
         * is_path_allowed checks both the lexical form and the realpath()
         * resolved form (symlink-escape). */
        if (!is_path_allowed(original)) {
            c->skipped++;
            continue;
        }
        /* The name is a file inside this snapshot: one path component, never "." or "..",
         * so a hand-edited manifest cannot make the restore read from outside the snapshot. */
        if (!snap_basename[0] || strchr(snap_basename, '/') || strcmp(snap_basename, ".") == 0 ||
            strcmp(snap_basename, "..") == 0) {
            c->skipped++;
            continue;
        }
        char src[1024];
        snprintf(src, sizeof(src), "%s/%s", snap_dir, snap_basename);
        int rc = copy_file(src, original);
        if (rc == 0) {
            c->restored++;
            mgmt_op_progress(1, 0);
        } else if (rc == BACKUP_CANCELLED) {
            fclose(f);
            free(line);
            return BACKUP_CANCELLED; /* the files restored so far stay restored */
        } else {
            c->failed++;
        }
    }
    fclose(f);
    free(line);
    return 0;
}

int backup_restore_ex(const char *tag, int64_t timestamp, backup_restore_counts_t *out) {
    backup_restore_counts_t c = { 0, 0, 0 };
    if (out) *out = c;
    if (backup_validate_tag(tag) != 0) return -1;
    pthread_mutex_lock(&g_backup_lock);
    char snapdir[1024];
    snprintf(snapdir, sizeof(snapdir), "%s/%s/%lld", BACKUPS_ROOT, tag,
             (long long)timestamp);
    struct stat st;
    if (stat(snapdir, &st) != 0 || !S_ISDIR(st.st_mode)) {
        pthread_mutex_unlock(&g_backup_lock);
        return -1;
    }
    int rc = restore_from_manifest(snapdir, &c);
    if (out) *out = c;
    pthread_mutex_unlock(&g_backup_lock);
    return rc;
}

int backup_restore(const char *tag, int64_t timestamp, int *out_restored) {
    backup_restore_counts_t c;
    int rc = backup_restore_ex(tag, timestamp, &c);
    if (out_restored) *out_restored = c.restored;
    return rc;
}

int backup_restore_reply(char *out, size_t cap, const char *tag_json, int rc,
                         const backup_restore_counts_t *c) {
    static const backup_restore_counts_t none = { 0, 0, 0 };
    char err[192] = "";
    if (!c) c = &none;
    int missed = c->skipped + c->failed;
    int ok = rc == 0 && c->restored > 0;
    if (rc != 0)
        snprintf(err, sizeof err, "snapshot not found or restore failed");
    else if (c->restored == 0 && missed == 0)
        snprintf(err, sizeof err, "nothing was restored: the snapshot lists no files");
    else if (c->restored == 0)
        snprintf(err, sizeof err,
                 "nothing was restored: %d file(s) could not be written back, %d entr%s skipped "
                 "(outside the allowed folders or damaged)",
                 c->failed, c->skipped, c->skipped == 1 ? "y was" : "ies were");
    return snprintf(out, cap,
                    "{\"ok\":%s,\"tag\":\"%s\",\"restored\":%d,\"skipped\":%d,\"failed\":%d,"
                    "\"partial\":%s,\"err\":\"%s\"}",
                    ok ? "true" : "false", tag_json ? tag_json : "", c->restored, c->skipped,
                    c->failed, ok && missed > 0 ? "true" : "false", err);
}

/* Deepest folder rm_rf goes into (fs_jobs.c's walkers use the same). A snapshot is a flat folder
 * of files; anything deeper was made by hand (fs.mkdir -p) and is left, not followed until the
 * worker's stack runs out. */
#define BACKUP_RM_MAX_DEPTH 64

static int rm_rf_in(const char *path, int depth, dev_t root_dev) {
    struct stat st;
    int rc = 0;
    if (depth > BACKUP_RM_MAX_DEPTH) return -1;
    if (lstat(path, &st) != 0) return -1;
    /* Never into another device than the root's: a drive mounted below is not ours to empty. */
    if (st.st_dev != root_dev) return -1;
    if (S_ISDIR(st.st_mode)) {
        DIR *d = opendir(path);
        if (d) {
            struct dirent *e;
            while ((e = readdir(d))) {
                if (strcmp(e->d_name, ".") == 0 ||
                    strcmp(e->d_name, "..") == 0)
                    continue;
                char child[1024];
                int n = snprintf(child, sizeof(child), "%s/%s", path, e->d_name);
                /* A cut name would be this folder again (or another entry): never recurse on it. */
                if (n < 0 || (size_t)n >= sizeof(child)) {
                    rc = -1;
                    continue;
                }
                if (rm_rf_in(child, depth + 1, root_dev) != 0) rc = -1;
            }
            closedir(d);
        }
        if (rmdir(path) != 0) rc = -1;
        return rc;
    }
    return unlink(path);
}

static int rm_rf(const char *path) {
    struct stat st;
    if (lstat(path, &st) != 0) return -1;
    return rm_rf_in(path, 0, st.st_dev);
}

int backup_delete(const char *tag, int64_t timestamp) {
    if (backup_validate_tag(tag) != 0) return -1;
    pthread_mutex_lock(&g_backup_lock);
    char snapdir[1024];
    snprintf(snapdir, sizeof(snapdir), "%s/%s/%lld", BACKUPS_ROOT, tag,
             (long long)timestamp);
    int rc = rm_rf(snapdir);
    /* Also try removing the tag dir if now empty. */
    char tagdir[640];
    snprintf(tagdir, sizeof(tagdir), "%s/%s", BACKUPS_ROOT, tag);
    rmdir(tagdir);
    pthread_mutex_unlock(&g_backup_lock);
    return rc;
}

void backup_init(void) {
    mkpath_p(BACKUPS_ROOT);
}
