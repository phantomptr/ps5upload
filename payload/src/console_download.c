/* JOB_OP_CONSOLE_DOWNLOAD: "Download to PS5". The helper downloads a link itself
 * (http_download.c) into a hidden .part file beside the destination, and renames it into place
 * only when the whole body arrived. Each .part is recorded before it is created (dl_inflight.h).
 *
 * Continuing: the .part's name comes from the destination path, so the same download started
 * again finds it. When the server sends the file in pieces with an ETag or Last-Modified, the
 * pieces already on disk are recorded (dl_resume.h, saved only after the .part is synced). A
 * download that stops on a network problem after its tries keeps both, and the same download
 * started again continues them (http_download.c checks that the server still has the same
 * file). Everything else that ends a download (a cancel, any other error, a server without
 * pieces) deletes the .part. A kept one is removed by the leftover sweep after
 * DL_RESUME_KEEP_DAYS, or when a different download for that name starts.
 *
 * Request (JSON): {"url", "path", "overwrite": bool, "insecure": bool, "connections": N,
 *                  "dns_fallback": bool}
 *   path         the file to create, absolute; the same write rule as every other helper write
 *                (ava1_glue.c may_write: the allowed roots, no "..", never the trust store)
 *   overwrite    replace an existing FILE of that name (never a folder); refused when absent/false
 *   insecure     do not check the HTTPS certificate (the user trusts this server)
 *   connections  1..8, default 4 (only servers that send pieces use more than one)
 *   dns_fallback default true: a public DNS when the PS5's finds nothing (dl_dns.h)
 * Result (JSON): {"bytes": N, "resumed": bytes already there}
 *
 * Based on the first version contributed by @toovoo (#1028). */

#include "console_download.h"
#include "dl_inflight.h"
#include "dl_resume.h"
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

enum { SPACE_CHECK_EVERY = 16 * 1024 * 1024, SAVE_EVERY_S = 5, BUSY_MAX = 16 };

typedef struct {
    ava1_op_ctx_t *op;
    const char *dir;
    const char *state_file;
    int fd;
    pthread_mutex_t mu;  /* everything below: several connections write at once */
    uint64_t room_left;  /* bytes that may be written before free space is checked again */
    uint64_t in_file;    /* bytes of the file written (or kept from before) */
    uint64_t credited;   /* progress shown; never goes back when a download starts again */
    uint64_t resumed;    /* bytes kept from an earlier attempt */
    int status;          /* the AVA1 error a failure reports */
    int persist;         /* the pieces may be recorded for later */
    int began;           /* start() ran: the file may have been changed */
    time_t last_save;
    dl_resume_rec *rec;
} download;

/* Two downloads finishing into the same name at once: the check and the rename are one step. */
static pthread_mutex_t publish_lock = PTHREAD_MUTEX_INITIALIZER;

/* The destinations downloading now, by the key their .part is named after. */
static pthread_mutex_t busy_lock = PTHREAD_MUTEX_INITIALIZER;
static uint64_t busy[BUSY_MAX];
static size_t n_busy;

/* 1 entered; 0 this file is already downloading; -1 too many downloads at once. */
static int busy_enter(uint64_t key) {
    int ok = 1;
    pthread_mutex_lock(&busy_lock);
    for (size_t i = 0; i < n_busy; i++)
        if (busy[i] == key) ok = 0;
    if (ok && n_busy == BUSY_MAX) ok = -1;
    if (ok == 1) busy[n_busy++] = key;
    pthread_mutex_unlock(&busy_lock);
    return ok;
}

static void busy_leave(uint64_t key) {
    pthread_mutex_lock(&busy_lock);
    for (size_t i = 0; i < n_busy; i++)
        if (busy[i] == key) {
            busy[i] = busy[--n_busy];
            break;
        }
    pthread_mutex_unlock(&busy_lock);
}

static uint64_t path_key(const char *path) {
    uint64_t h = 1469598103934665603ull;
    for (const unsigned char *p = (const unsigned char *)path; *p; p++) {
        h ^= *p;
        h *= 1099511628211ull;
    }
    return h;
}

static int state_file_for(char *out, size_t cap, uint64_t key) {
    int n = snprintf(out, cap, "%s/%016llx.state", DL_RESUME_DIR, (unsigned long long)key);
    return n > 0 && (size_t)n < cap;
}

static int stopped(void *arg) { return ava1_op_cancelled(((download *)arg)->op); }

static int g_helper_stopping;
void console_download_stopping(void) { __atomic_store_n(&g_helper_stopping, 1, __ATOMIC_RELEASE); }

/* Caller holds d->mu. */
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

/* Caller holds d->mu. Shows progress up to what is in the file, never backwards. */
static void credit(download *d) {
    uint64_t shown = d->in_file;
    /* A piece fetched again after a busy server shed its connection counts twice in in_file. */
    if (d->rec->total && shown > d->rec->total) shown = d->rec->total;
    if (shown > d->credited) {
        ava1_op_add(d->op, 0, shown - d->credited);
        d->credited = shown;
    }
}

/* Caller holds d->mu. Syncs the .part, then records the pieces it holds. */
static int save_locked(download *d) {
    if (!d->persist || !d->state_file) return -1;
    d->last_save = time(NULL);
    if (fsync(d->fd) != 0) return -1;
    return dl_resume_save(d->state_file, d->rec);
}

static const char *started(void *arg, const http_dl_info *info) {
    download *d = arg;
    const char *err = NULL;
    pthread_mutex_lock(&d->mu);
    d->began = 1;
    if (!info->resumed) {
        /* From the beginning: whatever an earlier attempt left goes. */
        if (ftruncate(d->fd, 0) != 0) err = "Could not write the download on the PS5";
        d->in_file = 0;
    }
    dl_resume_rec *r = d->rec;
    r->total = info->total;
    r->chunk = info->chunk;
    r->n_chunks = info->n_chunks;
    snprintf(r->etag, sizeof r->etag, "%s", info->etag);
    snprintf(r->last_modified, sizeof r->last_modified, "%s", info->last_modified);
    memset(r->done, 0, sizeof r->done);
    if (info->ranged && info->done) memcpy(r->done, info->done, (info->n_chunks + 7) / 8);
    d->persist = info->ranged && info->total && (r->etag[0] || r->last_modified[0]);
    if (info->resumed) {
        d->in_file = dl_resume_done_bytes(r);
        d->resumed = d->in_file;
    } else {
        d->resumed = 0;
        (void)unlink(d->state_file); /* the old pieces are gone */
    }
    ava1_op_set_total(d->op, 1, info->total);
    if (!err) err = check_space(d, info->total > d->in_file ? info->total - d->in_file : 0);
    credit(d);
    pthread_mutex_unlock(&d->mu);
    return err;
}

static const char *write_at(void *arg, uint64_t off, const void *bytes, size_t len) {
    download *d = arg;
    pthread_mutex_lock(&d->mu);
    if (len > d->room_left) {
        const char *err = check_space(d, len);
        if (err) {
            pthread_mutex_unlock(&d->mu);
            return err;
        }
    }
    d->room_left -= len;
    pthread_mutex_unlock(&d->mu);
    const unsigned char *p = bytes;
    for (size_t done = 0; done < len;) {
        ssize_t n = pwrite(d->fd, p + done, len - done, (off_t)(off + done));
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) {
            pthread_mutex_lock(&d->mu);
            if (n < 0 && (errno == ENOSPC || errno == EDQUOT)) d->status = AVA1_ERR_NO_SPACE;
            pthread_mutex_unlock(&d->mu);
            return "Could not write the download on the PS5";
        }
        done += (size_t)n;
    }
    pthread_mutex_lock(&d->mu);
    d->in_file += len;
    credit(d);
    pthread_mutex_unlock(&d->mu);
    return NULL;
}

static void piece_done(void *arg, uint32_t idx) {
    download *d = arg;
    pthread_mutex_lock(&d->mu);
    if (idx < d->rec->n_chunks) d->rec->done[idx / 8] |= (unsigned char)(1u << (idx % 8));
    /* Every piece marked so far had all its writes return: the sync below covers them. */
    if (d->persist && time(NULL) - d->last_save >= SAVE_EVERY_S) (void)save_locked(d);
    pthread_mutex_unlock(&d->mu);
}

/* For the leftover sweep: 1 when `part` has a recent record a download can continue. A stale
 * or broken record is removed (and its .part with it, by the sweep). */
static int keep_part(const char *part) {
    const char *name = strrchr(part, '/');
    char hex[17], file[DL_RESUME_PATH_MAX], want[DL_RESUME_PATH_MAX];
    struct stat st;
    int keep = 0;
    if (!name || strlen(name) != strlen("/.ps5upload-dl-0123456789abcdef.part")) return 0;
    memcpy(hex, name + strlen("/.ps5upload-dl-"), 16);
    hex[16] = '\0';
    if (snprintf(file, sizeof file, "%s/%s.state", DL_RESUME_DIR, hex) >= (int)sizeof file) return 0;
    /* One open of the record, its age and its text read through it (nothing checked by name and
     * then used by name). */
    int fd = open(file, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (fd < 0) return 0;
    dl_resume_rec *r = malloc(sizeof *r);
    if (r && fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && time(NULL) - st.st_mtime < DL_RESUME_KEEP_DAYS * 24 * 3600 &&
        dl_resume_read_fd(fd, r) == 0) {
        const char *slash = strrchr(r->path, '/');
        int n = slash ? snprintf(want, sizeof want, "%.*s/.ps5upload-dl-%s.part", (int)(slash - r->path), r->path, hex) : -1;
        keep = n > 0 && (size_t)n < sizeof want && strcmp(want, part) == 0;
    }
    close(fd);
    free(r);
    if (!keep) (void)unlink(file);
    return keep;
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
    uint64_t overwrite = 0, insecure = 0, connections = 0, dns_fallback = 1;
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
    (void)fsj_json_u64(json, "connections", &connections);
    (void)fsj_json_u64(json, "dns_fallback", &dns_fallback);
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

    /* The .part is named after the destination, so the same download started again finds it. */
    const uint64_t key = path_key(path);
    char state_file[DL_RESUME_PATH_MAX];
    int len = snprintf(tmp, sizeof tmp, "%s/.ps5upload-dl-%016llx.part", dir, (unsigned long long)key);
    if (len < 0 || (size_t)len >= sizeof tmp || !cfg->may_write(tmp) || !state_file_for(state_file, sizeof state_file, key)) {
        ava1_op_message(op, "The destination path is too long");
        return AVA1_ERR_PATH;
    }
    int entered = busy_enter(key);
    if (entered != 1) {
        ava1_op_message(op, entered == 0 ? "This file is already downloading on the PS5"
                                         : "The PS5 is already running 16 downloads; wait for one to finish");
        return entered == 0 ? AVA1_ERR_EXISTS : AVA1_ERR_IO;
    }
    download d = {.op = op, .dir = dir, .state_file = state_file, .fd = -1, .status = AVA1_ERR_IO};
    pthread_mutex_init(&d.mu, NULL);
    d.rec = calloc(1, sizeof *d.rec);
    dl_resume_rec *kept = calloc(1, sizeof *kept);
    http_dl_resume res;
    int resume = 0, rc;
    if (!d.rec || !kept) {
        ava1_op_message(op, "The PS5 is out of memory for the download");
        rc = AVA1_ERR_IO;
        goto out;
    }
    if (stopped(&d)) {
        rc = AVA1_ERR_CANCELLED;
        goto out;
    }

    /* What an earlier attempt kept: only for this destination, and for this link or, when the
     * server named a strong ETag, any link to the same file (a link that expired and was made
     * again). http_download checks the server still has that file before using any of it. */
    /* The .part is opened first and what was opened is checked (never a name checked, then
     * used): a plain file, not a link, is continued; anything else goes. */
    d.fd = -1;
    if (dl_resume_load(state_file, kept) == 0 && strcmp(kept->path, path) == 0 &&
        (strcmp(kept->url, url) == 0 || kept->etag[0])) {
        d.fd = open(tmp, O_RDWR | O_NOFOLLOW | O_CLOEXEC);
        if (d.fd >= 0 && (fstat(d.fd, &st) != 0 || !S_ISREG(st.st_mode))) {
            close(d.fd);
            d.fd = -1;
        }
    }
    if (d.fd >= 0) {
        /* Pieces past the end of the .part on disk are not there. */
        for (uint32_t i = 0; i < kept->n_chunks; i++) {
            uint64_t end = (uint64_t)i * kept->chunk + kept->chunk;
            if (end > kept->total) end = kept->total;
            if ((uint64_t)st.st_size < end) kept->done[i / 8] &= (unsigned char)~(1u << (i % 8));
        }
        resume = 1;
    } else {
        /* Another download's leftover for this name (or none): it goes. unlink never follows a
         * link and refuses a folder. */
        (void)unlink(tmp);
        (void)unlink(state_file);
    }
    /* This .part is recorded (live) before it exists, then an earlier run's leftovers go. The
     * order matters: a .part being continued may be one of those leftovers, older than the age the
     * sweep removes, and the sweep never touches a live entry. Swept first, it was unlinked under
     * the open fd and the finished download had nothing to publish. */
    (void)dl_inflight_add(tmp);
    (void)dl_inflight_sweep(time(NULL));
    if (!resume) {
        d.fd = open(tmp, O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0644);
        if (d.fd >= 0 && (fstat(d.fd, &st) != 0 || !S_ISREG(st.st_mode))) {
            close(d.fd);
            d.fd = -1;
            errno = EINVAL;
        }
    }
    if (d.fd < 0) {
        int e = errno;
        dl_inflight_remove(tmp);
        ava1_op_message(op, "Could not create the download file on the PS5");
        rc = e == ENOSPC || e == EDQUOT ? AVA1_ERR_NO_SPACE : AVA1_ERR_IO;
        goto out;
    }
    if (resume) {
        res.total = kept->total;
        res.chunk = kept->chunk;
        res.n_chunks = kept->n_chunks;
        memcpy(res.etag, kept->etag, sizeof res.etag);
        memcpy(res.last_modified, kept->last_modified, sizeof res.last_modified);
        res.done = kept->done;
        fprintf(stderr, "[download] continuing %s: %llu bytes kept\n", path,
                (unsigned long long)dl_resume_done_bytes(kept));
    }
    snprintf(d.rec->path, sizeof d.rec->path, "%s", path);
    snprintf(d.rec->url, sizeof d.rec->url, "%s", url);

    http_dl_opts opts = {.allow_unverified = insecure != 0,
                         .connections = connections > HTTP_DL_MAX_CONNS ? HTTP_DL_MAX_CONNS : (int)connections,
                         .dns_fallback = dns_fallback != 0,
                         .resume = resume ? &res : NULL};
    const http_dl_sink sink = {.arg = &d, .cancelled = stopped, .start = started, .write_at = write_at, .piece_done = piece_done};
    const char *err = http_download(url, &opts, &sink, msg);
    if (!err) err = publish(&d, tmp, path, overwrite != 0, cfg);
    if (err) {
        int cancelled = err == HTTP_DL_CANCELLED || stopped(&d);
        int saved = 0;
        if (cancelled && __atomic_load_n(&g_helper_stopping, __ATOMIC_ACQUIRE)) {
            /* Not the user's cancel: the helper is stopping. Keep what is there to continue. */
            if (!d.began && resume) {
                saved = 1;
            } else {
                pthread_mutex_lock(&d.mu);
                saved = save_locked(&d) == 0;
                pthread_mutex_unlock(&d.mu);
            }
            if (saved) err = "The PS5 helper restarted during the download";
        } else if (!cancelled && resume && !d.began) {
            /* The server never answered this time (offline, busy, a wrong link): the kept pieces
             * and their record were not touched, and stay for the next try. */
            saved = 1;
        } else if (!cancelled && opts.gave_up) {
            pthread_mutex_lock(&d.mu);
            saved = save_locked(&d) == 0;
            pthread_mutex_unlock(&d.mu);
        }
        if (saved) {
            /* Kept to continue: the same download started again picks it up. */
            close(d.fd);
            dl_inflight_release(tmp);
            fprintf(stderr, "[download] %s; kept %s to continue\n", err, tmp);
            ava1_op_message(op, "%.70s. Start the same download again to continue it.", err);
            rc = d.status;
            goto out;
        }
        /* The .part goes. Its name is this destination's own and the busy table lets one
         * download use it at a time; unlink never follows a link. */
        (void)unlink(tmp);
        (void)unlink(state_file);
        close(d.fd);
        dl_inflight_remove(tmp);
        if (cancelled) {
            ava1_op_message(op, "cancelled");
            rc = AVA1_ERR_CANCELLED;
            goto out;
        }
        fprintf(stderr, "[download] %s\n", err);
        ava1_op_message(op, "%s", err);
        rc = d.status;
        goto out;
    }
    struct stat fin;
    uint64_t bytes = fstat(d.fd, &fin) == 0 ? (uint64_t)fin.st_size : d.in_file;
    close(d.fd);
    (void)unlink(state_file);
    dl_inflight_remove(tmp);
    char result[96];
    len = snprintf(result, sizeof result, "{\"bytes\":%llu,\"resumed\":%llu}", (unsigned long long)bytes,
                   (unsigned long long)d.resumed);
    if (len > 0 && (size_t)len < sizeof result) (void)ava1_op_set_result(op, result, (size_t)len);
    ava1_op_add(op, 1, 0);
    rc = AVA1_STATUS_OK;
out:
    free(kept);
    free(d.rec);
    pthread_mutex_destroy(&d.mu);
    busy_leave(key);
    return rc;
}

void console_download_register(void) {
    const ava1_data_cfg_t *cfg = ava1_data_cfg();
    (void)mkdir(DL_RESUME_DIR, 0755);
    dl_inflight_set_keep(keep_part);
    /* Before the operation exists, so no download of this run is in the record yet. */
    dl_inflight_open(DL_INFLIGHT_PATH, cfg ? cfg->may_write : NULL, time(NULL));
    (void)ava1_op_register_ex(AVA1_JOB_OP_CONSOLE_DOWNLOAD, console_download_op, NULL, AVA1_OP_ONCE);
}
