#include "console_download.h"
#include "http_download.h"

#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "ava1_app_gen.h"
#include "ava1_data.h"
#include "ava1_op.h"
#include "fs_jobs.h"
#include "mgmt_fs.h"
#include "statvfs_avail.h"
#include "webui_codec.h"

typedef struct {
    ava1_op_ctx_t *op;
    const char *dir;
    int fd;
    uint64_t written;
    uint64_t space_until_check;
    int status;
} download;

static pthread_mutex_t publish_lock = PTHREAD_MUTEX_INITIALIZER;

static int stopped(void *arg) { return ava1_op_cancelled(((download *)arg)->op); }

static const char *check_space(download *d, uint64_t need) {
    struct statvfs vfs;
    if (statvfs(d->dir, &vfs) != 0) return "Could not check free space on the PS5";
    uint64_t block_size = (uint64_t)(vfs.f_frsize ? vfs.f_frsize : vfs.f_bsize);
    uint64_t reserve = mgmt_fs_reserve_for((uint64_t)vfs.f_blocks * block_size);
    uint64_t free = statvfs_avail_bytes(&vfs);
    if (free <= reserve || need > free - reserve) {
        d->status = AVA1_ERR_NO_SPACE;
        return "There is not enough free space on the PS5";
    }
    const uint64_t interval = 16 * 1024 * 1024;
    d->space_until_check = free - reserve < interval ? free - reserve : interval;
    return NULL;
}

static const char *started(void *arg, uint64_t total) {
    download *d = arg;
    ava1_op_set_total(d->op, 1, total);
    return check_space(d, total);
}

static const char *write_bytes(void *arg, const void *bytes, size_t len) {
    download *d = arg;
    if (len > d->space_until_check) {
        const char *err = check_space(d, len);
        if (err) return err;
    }
    const unsigned char *data = bytes;
    for (size_t offset = 0; offset < len;) {
        if (stopped(d)) return "cancelled";
        ssize_t n = write(d->fd, data + offset, len - offset);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) {
            if (n < 0 && (errno == ENOSPC || errno == EDQUOT)) d->status = AVA1_ERR_NO_SPACE;
            return "Could not write the downloaded data on the PS5";
        }
        offset += (size_t)n;
    }
    d->space_until_check -= len;
    d->written += len;
    ava1_op_add(d->op, 0, len);
    return NULL;
}

static const char *publish(download *d, const char *tmp, const char *path,
                           const ava1_data_cfg_t *cfg) {
    struct stat st, original;
    if (fsync(d->fd) != 0 || fstat(d->fd, &original) != 0) return "Could not finish writing the download";
    const char *err = NULL;
    pthread_mutex_lock(&publish_lock);
    if (stopped(d)) {
        err = "cancelled";
    } else if (lstat(path, &st) == 0) {
        d->status = AVA1_ERR_EXISTS;
        err = "A file with that name already exists on the PS5";
    } else if (errno != ENOENT || !cfg->may_write(path) || !cfg->may_write(tmp) ||
               lstat(tmp, &st) != 0 || st.st_dev != original.st_dev || st.st_ino != original.st_ino ||
               !cfg->same_device || cfg->same_device(tmp, d->dir) != 1) {
        err = "The download destination changed while the file was being saved";
    } else if (rename(tmp, path) != 0) {
        err = "Could not move the completed download into place";
    }
    pthread_mutex_unlock(&publish_lock);
    return err;
}

static int console_download_op(void *unused, ava1_op_ctx_t *op, const uint8_t *args, size_t n) {
    char url[4096], path[1024], dir[1024], tmp[1024];
    char message[HTTP_DOWNLOAD_MESSAGE_CAP];
    const char *json = (const char *)args;
    struct stat st;
    const ava1_data_cfg_t *cfg = ava1_data_cfg();
    (void)unused;
    (void)n; /* AVA1 ends the arguments with a NUL */
    if (!fsj_json_str(json, "url", url, sizeof url) ||
        !fsj_json_str(json, "path", path, sizeof path) ||
        fsj_normalize_path(path) != 0 || fsj_path_is_root(path) || !cfg->may_write || !cfg->may_write(path)) {
        ava1_op_message(op, "Choose a valid URL and a writable file path on the PS5");
        return AVA1_ERR_PATH;
    }
    if (lstat(path, &st) == 0 || errno != ENOENT) {
        ava1_op_message(op, "The destination file already exists or cannot be accessed");
        return AVA1_ERR_EXISTS;
    }
    size_t dir_len = (size_t)(strrchr(path, '/') - path);
    memcpy(dir, path, dir_len);
    dir[dir_len] = '\0';
    if (stat(dir, &st) != 0 || !S_ISDIR(st.st_mode)) {
        ava1_op_message(op, "Choose an existing folder on the PS5");
        return AVA1_ERR_PATH;
    }
    unsigned random[2];
    arc4random_buf(random, sizeof random);
    int len = snprintf(tmp, sizeof tmp, "%s/.ps5upload-download-%08x%08x.part", dir, random[0], random[1]);
    if (len < 0 || (size_t)len >= sizeof tmp || !cfg->may_write(tmp)) {
        ava1_op_message(op, "The destination path is too long or is protected");
        return AVA1_ERR_PATH;
    }
    download d = { .op = op, .dir = dir, .status = AVA1_ERR_IO };
    if (stopped(&d)) return AVA1_ERR_CANCELLED;
    d.fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0644);
    if (d.fd < 0) {
        ava1_op_message(op, "Could not create a temporary file on the PS5");
        return errno == ENOSPC || errno == EDQUOT ? AVA1_ERR_NO_SPACE : AVA1_ERR_IO;
    }

    char result[64];
    const http_download_sink sink = { .arg = &d, .cancelled = stopped, .start = started, .write = write_bytes };
    const char *err = http_download(url, &sink, message);
    if (!err) {
        len = snprintf(result, sizeof result, "{\"bytes\":%llu}", (unsigned long long)d.written);
        if (len < 0 || (size_t)len >= sizeof result || ava1_op_set_result(op, result, (size_t)len) != 0)
            err = "Could not record the downloaded file size";
    }
    if (!err) err = publish(&d, tmp, path, cfg);
    if (err) {
        /* Clean up only the temporary file we created. The folder may have been moved. */
        struct stat original;
        if (fstat(d.fd, &original) == 0 && lstat(tmp, &st) == 0 &&
            st.st_dev == original.st_dev && st.st_ino == original.st_ino) (void)unlink(tmp);
        close(d.fd);
        if (stopped(&d) || strcmp(err, "cancelled") == 0) {
            ava1_op_message(op, "cancelled");
            return AVA1_ERR_CANCELLED;
        }
        ava1_op_message(op, "%s", err);
        return d.status;
    }
    close(d.fd);
    ava1_op_add(op, 1, 0);
    return AVA1_STATUS_OK;
}

void console_download_register(void) {
    (void)ava1_op_register_ex(AVA1_JOB_OP_CONSOLE_DOWNLOAD, console_download_op, NULL, AVA1_OP_ONCE);
}
