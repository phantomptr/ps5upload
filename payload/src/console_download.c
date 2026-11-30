/* JOB_OP_CONSOLE_DOWNLOAD: "Download to PS5". The helper downloads a link itself
 * (http_download.c) into a hidden .part file beside the destination, and renames it into place
 * only when the whole body arrived. A failure or a cancel deletes the .part. Each .part is
 * recorded before it is created (dl_inflight.h), so one left by a helper that stopped part way
 * is removed at the next start or before the next download.
 *
 * Request (JSON): {"url", "path", "overwrite": bool, "insecure": bool}
 *   path       the file to create, absolute; the same write rule as every other helper write
 *              (ava1_glue.c may_write: the allowed roots, no "..", never the trust store)
 *   overwrite  replace an existing FILE of that name (never a folder); refused when absent/false
 *   insecure   the user accepted unverified HTTPS (see http_download.h)
 * Result (JSON): {"bytes": N}
 *
 * Based on the first version contributed by @toovoo (#1028). */

#include "console_download.h"
#include "dl_inflight.h"
#include "http_download.h"

#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <time.h>
#include <unistd.h>

#include "ava1_app_gen.h"
#include "ava1_data.h"
#include "ava1_op.h"
#include "fs_jobs.h"
#include "mgmt_fs.h"
#include "statvfs_avail.h"

enum { SPACE_CHECK_EVERY = 16 * 1024 * 1024 };

typedef struct {
    ava1_op_ctx_t *op;
    const char *dir;
    int fd;
    uint64_t written;
    uint64_t room_left; /* bytes that may be written before free space is checked again */
    int status;         /* the AVA1 error a failure reports */
} download;

/* Two downloads finishing into the same name at once: the check and the rename are one step. */
static pthread_mutex_t publish_lock = PTHREAD_MUTEX_INITIALIZER;

static int stopped(void *arg) { return ava1_op_cancelled(((download *)arg)->op); }

static const char *check_space(download *d, uint64_t need) {
    struct statvfs vfs;
    if (statvfs(d->dir, &vfs) != 0) return "Could not check free space on the PS5";
    uint64_t block = (uint64_t)(vfs.f_frsize ? vfs.f_frsize : vfs.f_bsize);
    uint64_t reserve = mgmt_fs_reserve_for((uint64_t)vfs.f_blocks * block);
    uint64_t avail = statvfs_avail_bytes(&vfs);
    if (avail <= reserve || need > avail - reserve) {
        d->status = AVA1_ERR_NO_SPACE;
        return "Not enough free space on the PS5 for this file";
    }
    uint64_t room = avail - reserve;
    d->room_left = room < SPACE_CHECK_EVERY ? room : SPACE_CHECK_EVERY;
    return NULL;
}

static const char *started(void *arg, uint64_t total) {
    download *d = arg;
    ava1_op_set_total(d->op, 1, total);
    return check_space(d, total);
}

static const char *write_bytes(void *arg, const void *bytes, size_t len) {
    download *d = arg;
    if (len > d->room_left) {
        const char *err = check_space(d, len);
        if (err) return err;
    }
    const unsigned char *p = bytes;
    for (size_t off = 0; off < len;) {
        ssize_t n = write(d->fd, p + off, len - off);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) {
            if (n < 0 && (errno == ENOSPC || errno == EDQUOT)) d->status = AVA1_ERR_NO_SPACE;
            return "Could not write the download on the PS5";
        }
        off += (size_t)n;
    }
    d->room_left -= len;
    d->written += len;
    ava1_op_add(d->op, 0, len);
    return NULL;
}

/* Moves the finished .part over `path`. The same rules as at the start, checked again because
 * the folder may have changed during a long download. */
static const char *publish(download *d, const char *tmp, const char *path, int overwrite,
                           const ava1_data_cfg_t *cfg) {
    struct stat st, mine;
    if (fsync(d->fd) != 0 || fstat(d->fd, &mine) != 0) return "Could not finish writing the download";
    const char *err = NULL;
    pthread_mutex_lock(&publish_lock);
    int exists = lstat(path, &st) == 0;
    if (stopped(d)) {
        err = HTTP_DL_CANCELLED;
    } else if (!exists && errno != ENOENT) {
        err = "Could not check the destination on the PS5";
    } else if (exists && !overwrite) {
        d->status = AVA1_ERR_EXISTS;
        err = "A file with that name already exists on the PS5";
    } else if (exists && !S_ISREG(st.st_mode)) {
        d->status = AVA1_ERR_EXISTS;
        err = "A folder or link with that name is in the way on the PS5";
    } else if (!cfg->may_write(path) || !cfg->may_write(tmp) || lstat(tmp, &st) != 0 ||
               st.st_dev != mine.st_dev || st.st_ino != mine.st_ino || !cfg->same_device ||
               cfg->same_device(tmp, d->dir) != 1) {
        d->status = AVA1_ERR_PATH;
        err = "The destination changed while the file was downloading";
    } else if (rename(tmp, path) != 0) {
        err = "Could not move the finished download into place";
    }
    pthread_mutex_unlock(&publish_lock);
    return err;
}

static int console_download_op(void *unused, ava1_op_ctx_t *op, const uint8_t *args, size_t n) {
    char url[HTTP_DL_URL_CAP], path[1024], dir[1024], tmp[1024], msg[HTTP_DL_MSG_CAP];
    const char *json = (const char *)args;
    const ava1_data_cfg_t *cfg = ava1_data_cfg();
    uint64_t overwrite = 0, insecure = 0;
    struct stat st;
    (void)unused;
    /* AVA1 puts a NUL after the n argument bytes (ava1_op.c), so they read as C text. An
     * embedded NUL only shortens the JSON. ERR_PATH, not ERR_PROTOCOL: the engine reads that
     * one as an older helper that does not know this operation. */
    if (!args || n == 0) {
        ava1_op_message(op, "Invalid download request");
        return AVA1_ERR_PATH;
    }
    (void)fsj_json_u64(json, "overwrite", &overwrite);
    (void)fsj_json_u64(json, "insecure", &insecure);
    if (!fsj_json_str(json, "url", url, sizeof url) || !fsj_json_str(json, "path", path, sizeof path) ||
        fsj_normalize_path(path) != 0 || fsj_path_is_root(path) || !cfg || !cfg->may_write ||
        !cfg->may_write(path)) {
        ava1_op_message(op, "Choose a link and a file name in a folder the PS5 may write to");
        return AVA1_ERR_PATH;
    }
    const char *slash = strrchr(path, '/');
    const char *name = slash + 1; /* normalized and not a root: there is a '/' and a name */
    size_t dir_len = (size_t)(slash - path);
    if (!*name || dir_len == 0 || strcmp(name, ".") == 0 || strcmp(name, "..") == 0) {
        ava1_op_message(op, "Choose a file name");
        return AVA1_ERR_PATH;
    }
    memcpy(dir, path, dir_len);
    dir[dir_len] = '\0';
    if (stat(dir, &st) != 0 || !S_ISDIR(st.st_mode)) {
        ava1_op_message(op, "The folder does not exist on the PS5");
        return AVA1_ERR_PATH;
    }
    if (lstat(path, &st) == 0) {
        if (!overwrite) {
            ava1_op_message(op, "A file with that name already exists on the PS5");
            return AVA1_ERR_EXISTS;
        }
        if (!S_ISREG(st.st_mode)) {
            ava1_op_message(op, "A folder or link with that name is in the way on the PS5");
            return AVA1_ERR_EXISTS;
        }
    } else if (errno != ENOENT) {
        ava1_op_message(op, "Could not check the destination on the PS5");
        return AVA1_ERR_IO;
    }

    unsigned rnd[2];
    arc4random_buf(rnd, sizeof rnd);
    int len = snprintf(tmp, sizeof tmp, "%s/.ps5upload-dl-%08x%08x.part", dir, rnd[0], rnd[1]);
    if (len < 0 || (size_t)len >= sizeof tmp || !cfg->may_write(tmp)) {
        ava1_op_message(op, "The destination path is too long");
        return AVA1_ERR_PATH;
    }
    download d = {.op = op, .dir = dir, .fd = -1, .status = AVA1_ERR_IO};
    if (stopped(&d)) return AVA1_ERR_CANCELLED;
    /* An earlier run's leftovers first, then this .part, recorded before it exists. */
    (void)dl_inflight_sweep(time(NULL));
    (void)dl_inflight_add(tmp);
    d.fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0644);
    if (d.fd < 0) {
        int e = errno;
        dl_inflight_remove(tmp);
        ava1_op_message(op, "Could not create the download file on the PS5");
        return e == ENOSPC || e == EDQUOT ? AVA1_ERR_NO_SPACE : AVA1_ERR_IO;
    }

    const http_dl_sink sink = {.arg = &d, .cancelled = stopped, .start = started, .write = write_bytes};
    const char *err = http_download(url, insecure != 0, &sink, msg);
    if (!err) err = publish(&d, tmp, path, overwrite != 0, cfg);
    if (err) {
        /* Delete only the .part this run made: compared by inode, the folder may have moved. */
        struct stat mine;
        if (fstat(d.fd, &mine) == 0 && lstat(tmp, &st) == 0 && st.st_dev == mine.st_dev &&
            st.st_ino == mine.st_ino)
            (void)unlink(tmp);
        close(d.fd);
        dl_inflight_remove(tmp);
        if (err == HTTP_DL_CANCELLED || stopped(&d)) {
            ava1_op_message(op, "cancelled");
            return AVA1_ERR_CANCELLED;
        }
        fprintf(stderr, "[download] %s\n", err);
        ava1_op_message(op, "%s", err);
        return d.status;
    }
    close(d.fd);
    dl_inflight_remove(tmp);
    char result[64];
    len = snprintf(result, sizeof result, "{\"bytes\":%llu}", (unsigned long long)d.written);
    if (len > 0 && (size_t)len < sizeof result) (void)ava1_op_set_result(op, result, (size_t)len);
    ava1_op_add(op, 1, 0);
    return AVA1_STATUS_OK;
}

void console_download_register(void) {
    const ava1_data_cfg_t *cfg = ava1_data_cfg();
    /* Before the operation exists, so no download of this run is in the record yet. */
    dl_inflight_open(DL_INFLIGHT_PATH, cfg ? cfg->may_write : NULL, time(NULL));
    (void)ava1_op_register_ex(AVA1_JOB_OP_CONSOLE_DOWNLOAD, console_download_op, NULL, AVA1_OP_ONCE);
}
