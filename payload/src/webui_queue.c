/* See include/webui_queue.h. The state is console_queue.c's; this file starts and watches jobs.
 * No Sony API is called here: the routes it goes through do their own locking, and a cancel on the
 * console (#1017) goes through webui_pkg_console_cancel (install_cancel_ps5.c). */
#include "power_phase.h"
#include "webui_queue.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "atomic_file.h"
#include "console_events.h"
#include "console_queue.h"
#include "proc_identity.h"
#include "webui_api.h"
#include "webui_codec.h"
#include "webui_pkg.h"
#include "webui_server.h"

#define TICK_MS 1000
/* Another install on the console (or a conversion): tried again this much later. */
#define BUSY_RETRY_MS 15000
#define REPLY_MAX (16u * 1024u)
/* The whole queue as JSON: CQ_MAX items of full paths fit (memory never written to costs nothing). */
#define FILE_MAX (4u * 1024u * 1024u)
#define STAGE_PREFIX "queue-"

static pthread_once_t g_once = PTHREAD_ONCE_INIT;
static uint32_t g_cancel_sent; /* the item whose job was already asked to stop */

static uint64_t mono_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000u + (uint64_t)ts.tv_nsec / 1000000u;
}

static void sleep_ms(unsigned ms) {
    struct timespec ts = { (time_t)(ms / 1000u), (long)(ms % 1000u) * 1000000L };
    while (nanosleep(&ts, &ts) != 0) {
    }
}

/* One save at a time: the page's threads (add, cancel, move to top, clear) and the runner all
 * save, and they share one temp file. Two at once could rename a mix of both into place. */
static pthread_mutex_t g_save_mu = PTHREAD_MUTEX_INITIALIZER;

static void save(void) {
    char *buf;
    int n;
    static time_t failed_at; /* the last save that could not be written; under g_save_mu */
    if (!cq_dirty()) return;
    cev_emit("queue.changed", ""); /* every surface re-reads the queue (console_events.h) */
    buf = malloc(FILE_MAX);
    if (!buf) return;
    pthread_mutex_lock(&g_save_mu);
    /* A full drive fails every save: once every 30 s then, not on every tick. */
    if (failed_at && time(NULL) - failed_at < 30) {
        pthread_mutex_unlock(&g_save_mu);
        free(buf);
        return;
    }
    /* Marked saved before the copy is taken: a change made while this one is written marks it
     * again and is saved next (marked after, that change was lost until something else changed). */
    cq_saved();
    n = cq_serialize(buf, FILE_MAX);
    if (n < 0 || atomic_file_write(CQ_FILE, CQ_FILE ".tmp", buf, (size_t)n, 0644) != 0) {
        cq_unsaved();
        failed_at = time(NULL);
        fprintf(stderr, "queue: could not save %s (trying again in 30 s)\n", CQ_FILE);
    } else {
        failed_at = 0;
    }
    pthread_mutex_unlock(&g_save_mu);
    free(buf);
}

static void load(void) {
    FILE *f = fopen(CQ_FILE, "rb");
    char *buf;
    size_t n;
    int count;
    if (!f) return;
    buf = malloc(FILE_MAX);
    if (!buf) {
        fclose(f);
        return;
    }
    n = fread(buf, 1, FILE_MAX - 1, f);
    fclose(f);
    buf[n] = '\0';
    count = cq_deserialize(buf, n, (int64_t)time(NULL));
    free(buf);
    if (count < 0) fprintf(stderr, "queue: %s is not a queue; starting empty\n", CQ_FILE);
    else if (count > 0) fprintf(stderr, "queue: %d item(s) read%s\n", count, cq_paused() ? " (paused)" : "");
}

/* {"k":"<escaped v>"} pairs into one object. */
static void put(char *out, size_t cap, size_t *pos, const char *k, const char *v) {
    size_t need;
    int w;
    if (*pos >= cap) return;
    w = snprintf(out + *pos, cap - *pos, "%s\"%s\":\"", *pos > 1 ? "," : "", k);
    if (w < 0 || (size_t)w >= cap - *pos) {
        *pos = cap;
        return;
    }
    *pos += (size_t)w;
    need = webui_json_escape(out + *pos, cap - *pos, v, strlen(v));
    if (need >= cap - *pos || cap - *pos - need < 3) {
        *pos = cap;
        return;
    }
    *pos += need;
    out[(*pos)++] = '"';
    out[*pos] = '\0';
}

/* One route call; the HTTP status, the reply's "error" token (or "") into err. */
static int call(const char *route, const char *body, char *reply, char err[CQ_ERR_MAX]) {
    int st = webui_api_call(route, body, reply, REPLY_MAX);
    err[0] = '\0';
    if (st != 200 && webui_json_str(reply, strlen(reply), "error", err, CQ_ERR_MAX) != 1)
        snprintf(err, CQ_ERR_MAX, "%s", st < 0 ? "internal" : "failed");
    return st;
}

static void parent_of(const char *path, char *out, size_t cap) {
    const char *slash = strrchr(path, '/');
    size_t len = slash ? (size_t)(slash - path) : 0;
    if (len >= cap) len = cap - 1;
    memcpy(out, path, len);
    out[len] = '\0';
}

/* Starts the copy src -> dest; the job ("smb:<id>" or 32 hex) into job. 0, or the cause in err. */
static int start_copy(const char *src, const char *dest, char *job, char *reply, char err[CQ_ERR_MAX]) {
    char body[2 * CQ_PATH_MAX * 6 + 64], dir[CQ_PATH_MAX], id[CQ_JOB_MAX];
    size_t pos = 1;
    int smb = !strncmp(src, "smb://", 6), st;
    body[0] = '{';
    body[1] = '\0';
    parent_of(dest, dir, sizeof dir);
    if (dir[0]) {
        put(body, sizeof body, &pos, "path", dir);
        if (pos < sizeof body - 2) {
            memcpy(body + pos, "}", 2);
            (void)call("/api/fs/mkdir", body, reply, err); /* one that is there is fine */
        }
        pos = 1;
        body[1] = '\0';
    }
    put(body, sizeof body, &pos, "src", src);
    put(body, sizeof body, &pos, "dest", dest);
    if (pos >= sizeof body - 2) {
        snprintf(err, CQ_ERR_MAX, "path_too_long");
        return -1;
    }
    memcpy(body + pos, "}", 2);
    st = call(smb ? "/api/smb/copy" : "/api/fs/copy", body, reply, err);
    if (st != 200) return -1;
    if (webui_json_str(reply, strlen(reply), "job", id, sizeof id) != 1 || !id[0]) {
        snprintf(err, CQ_ERR_MAX, "bad_reply");
        return -1;
    }
    snprintf(job, CQ_JOB_MAX, "%s%s", smb ? "smb:" : "", id);
    return 0;
}

/* Starts the console's install of item `it` (cq_install_body: its package on the share when
 * `stream`, else its staged copy or where it is; replacing the installed game when it says so).
 * 0 started, 1 the console is busy (try later), -1 failed (err). */
static int start_install(const cq_item_t *it, int stream, char *job, char *reply, char err[CQ_ERR_MAX]) {
    char body[CQ_PATH_MAX * 6 + 64];
    int st;
    if (cq_install_body(it, stream, body, sizeof body) < 0) {
        snprintf(err, CQ_ERR_MAX, "path_too_long");
        return -1;
    }
    st = call("/api/pkg/install", body, reply, err);
    /* An install that has to wait its turn, not a failure (cq_install_waits): the page's own install
     * or a conversion, the installer daemon serving another surface's install (pkg_install_daemon_busy,
     * G2 in the sync design), the install lock or a lease another device holds on the install slot. */
    if ((st == 409 || st == 503) && cq_install_waits(err)) {
        char who[40];
        /* "pkg_install_busy_by" names the device that holds the console's install lock */
        if (!strcmp(err, "pkg_install_busy_by") && webui_json_str(reply, strlen(reply), "detail", who, sizeof who) == 1)
            snprintf(err, CQ_ERR_MAX, "pkg_install_busy_by: %s", who);
        return 1;
    }
    if (st != 200) return -1;
    if (webui_json_str(reply, strlen(reply), "job", job, CQ_JOB_MAX) != 1 || !job[0]) {
        snprintf(err, CQ_ERR_MAX, "bad_reply");
        return -1;
    }
    return 0;
}

/* Where an archive from a share is copied before it is unpacked: beside the folder it is unpacked into
 * (same drive, so "free" can delete it as it goes), named by the item. 0, or -1 when it does not fit. */
static int extract_stage(const cq_item_t *it, char *out, size_t cap) {
    char dir[CQ_PATH_MAX];
    const char *base = strrchr(it->src, '/');
    int k;
    parent_of(it->dest, dir, sizeof dir);
    if (!dir[0] || !base || !base[1]) return -1;
    k = snprintf(out, cap, "%s/.ps5u-extract-%lu-%s", dir, (unsigned long)it->id, base + 1);
    return k < 0 || (size_t)k >= cap ? -1 : 0;
}

/* The staging copy of a package (or an archive) from a share is ours to remove when the install (or
 * the unpacking) never got it, or did not finish with it. */
static void drop_stage(const cq_item_t *it) {
    if (it->kind == CQ_INSTALL && cq_own_stage(it->dest, WEBUI_PKG_STAGE_DIR "/" STAGE_PREFIX)) (void)unlink(it->dest);
    if (it->kind == CQ_EXTRACT && !strncmp(it->src, "smb://", 6)) {
        char stage[CQ_PATH_MAX];
        if (extract_stage(it, stage, sizeof stage) == 0) (void)unlink(stage);
    }
}

/* Unpacks the archive at `path` into `dest` (ARCHIVE_EXTRACT through /api/fs/extract); `free`: the archive
 * is deleted as it is unpacked (only ever our own staged copy). 0 started, -1 failed (err). */
static int start_extract(const char *path, const char *dest, int free_it, char *job, char *reply, char err[CQ_ERR_MAX]) {
    char body[2 * CQ_PATH_MAX * 6 + 64];
    size_t pos = 1;
    int st;
    body[0] = '{';
    body[1] = '\0';
    put(body, sizeof body, &pos, "path", path);
    put(body, sizeof body, &pos, "dest", dest);
    if (pos >= sizeof body - 24) {
        snprintf(err, CQ_ERR_MAX, "path_too_long");
        return -1;
    }
    snprintf(body + pos, sizeof body - pos, "%s}", free_it ? ",\"free\":true" : "");
    st = call("/api/fs/extract", body, reply, err);
    if (st != 200) return -1;
    if (webui_json_str(reply, strlen(reply), "job", job, CQ_JOB_MAX) != 1 || !job[0]) {
        snprintf(err, CQ_ERR_MAX, "bad_reply");
        return -1;
    }
    return 0;
}

static void extract_step(cq_item_t *it, char *reply) {
    char job[CQ_JOB_MAX], err[CQ_ERR_MAX], stage[CQ_PATH_MAX];
    int staged = !strncmp(it->src, "smb://", 6);
    if (staged && extract_stage(it, stage, sizeof stage) != 0) {
        cq_finish(it->id, CQ_FAILED, "path_too_long", (int64_t)time(NULL));
        return;
    }
    if (start_extract(staged ? stage : it->src, it->dest, staged, job, reply, err) != 0) {
        drop_stage(it);
        cq_finish(it->id, CQ_FAILED, err, (int64_t)time(NULL));
    } else
        cq_set_job(it->id, job, 1);
}

/* The install step of an item: from its staged copy (removed once installed) or where it is. */
static void install_step(cq_item_t *it, char *reply) {
    char job[CQ_JOB_MAX], err[CQ_ERR_MAX];
    int rc = start_install(it, 0, job, reply, err);
    if (rc == 1) {
        /* stopped while it waited for the console: its staged package is not kept for nothing */
        if (cq_wait(it->id, err, mono_ms() + BUSY_RETRY_MS)) drop_stage(it);
    } else if (rc < 0) {
        drop_stage(it);
        cq_finish(it->id, CQ_FAILED, err, (int64_t)time(NULL));
    } else
        cq_set_job(it->id, job, 1);
}

static void fall_back(cq_item_t *it, char *reply, const char *why);

/* The stream install of a package on a share (step CQ_STEP_STREAM): the install job serves it from
 * the share itself (webui_pkg.c). Busy: waits as any install does. */
static void stream_step(cq_item_t *it, char *reply) {
    char job[CQ_JOB_MAX], err[CQ_ERR_MAX];
    int rc;
    cq_set_job(it->id, "", CQ_STEP_STREAM);
    it->step = CQ_STEP_STREAM;
    rc = start_install(it, 1, job, reply, err);
    if (rc == 1) (void)cq_wait(it->id, err, mono_ms() + BUSY_RETRY_MS);
    else if (rc < 0 && cq_stream_falls_back(err)) fall_back(it, reply, err);
    else if (rc < 0) cq_finish(it->id, CQ_FAILED, err, (int64_t)time(NULL));
    else cq_set_job(it->id, job, CQ_STEP_STREAM);
}

static void copy_step(cq_item_t *it, char *reply);

/* Streaming could not start: the copy way instead, at once. `why` is the install's own message
 * ("pkg_install_stream_unavailable: <cause>"), logged so a bug report says why it copied (#1073). */
static void fall_back(cq_item_t *it, char *reply, const char *why) {
    fprintf(stderr, "queue: item %lu cannot install straight from the share (%s); copying it first\n",
            (unsigned long)it->id, why && why[0] ? why : "no cause");
    cq_set_job(it->id, "", 0);
    it->step = 0;
    copy_step(it, reply);
}

static void begin(cq_item_t *it, char *reply) {
    char job[CQ_JOB_MAX], err[CQ_ERR_MAX] = "";
    if (it->kind == CQ_EXTRACT) {
        char stage[CQ_PATH_MAX];
        /* one on the console unpacks where it is; one on a share is copied beside the folder first */
        if (strncmp(it->src, "smb://", 6) != 0 || it->step == 1) {
            extract_step(it, reply);
            return;
        }
        if (extract_stage(it, stage, sizeof stage) != 0 || start_copy(it->src, stage, job, reply, err) != 0) {
            drop_stage(it);
            cq_finish(it->id, CQ_FAILED, err[0] ? err : "path_too_long", (int64_t)time(NULL));
        } else
            cq_set_job(it->id, job, 0);
        return;
    }
    if (it->kind == CQ_COPY) {
        if (start_copy(it->src, it->dest, job, reply, err) != 0) cq_finish(it->id, CQ_FAILED, err, (int64_t)time(NULL));
        else cq_set_job(it->id, job, 0);
        return;
    }
    /* an install: one on a share streams from it (#1073), or, when that cannot start, is copied into
     * the staging folder first (as the Library did before) */
    if (strncmp(it->src, "smb://", 6) != 0 || it->step == 1) {
        install_step(it, reply);
        return;
    }
    if (it->step == CQ_STEP_STREAM || !it->dest[0]) {
        stream_step(it, reply);
        return;
    }
    copy_step(it, reply);
}

/* The copy into the staging folder of an install from a share (step 0). */
static void copy_step(cq_item_t *it, char *reply) {
    char job[CQ_JOB_MAX], err[CQ_ERR_MAX];
    {
        char stage[CQ_PATH_MAX];
        snprintf(stage, sizeof stage, "%s/%s%lu-%lld.pkg", WEBUI_PKG_STAGE_DIR, STAGE_PREFIX, (unsigned long)it->id,
                 (long long)time(NULL));
        cq_set_dest(it->id, stage);
        if (start_copy(it->src, stage, job, reply, err) != 0) {
            (void)unlink(stage);
            cq_finish(it->id, CQ_FAILED, err, (int64_t)time(NULL));
        } else
            cq_set_job(it->id, job, 0);
    }
}

/* An install that was asked to rename (#1140): the job's result says whether the name could not be
 * changed ({"name_kept":"<why>"}, webui_pkg.c); the page shows that beside the item. */
static void name_note(const cq_item_t *it, const char *reply, int smb) {
    char *result = malloc(1024), *why = malloc(CQ_NOTE_MAX);
    if (!smb && result && why && webui_json_str(reply, strlen(reply), "result", result, 1024) == 1 &&
        webui_json_str(result, strlen(result), "name_kept", why, CQ_NOTE_MAX) == 1 && why[0])
        cq_set_note(it->id, why);
    free(result);
    free(why);
}

/* `it` is a copy taken before its job was asked about: a Stop pressed since then counts too, before
 * the next step starts (it was missed, and the card went from "Stopping" to "Done"). */
static void stop_seen(cq_item_t *it) {
    cq_item_t *live = malloc(sizeof *live);
    if (live && cq_get(it->id, live) && live->cancel) it->cancel = 1;
    free(live);
}

/* Reads the running item's job and moves it along. */
static void watch(cq_item_t *it, char *reply) {
    char body[CQ_JOB_MAX + 16], state[16], err[CQ_ERR_MAX];
    int smb = !strncmp(it->job, "smb:", 4), st;
    const char *id = smb ? it->job + 4 : it->job;
    uint64_t done = 0, total = 0;
    if (!it->job[0]) {
        /* between steps (a restart of the runner, a lost start): start the step again */
        if (it->cancel) cq_finish(it->id, CQ_CANCELLED, NULL, (int64_t)time(NULL));
        else begin(it, reply);
        return;
    }
    snprintf(body, sizeof body, "{\"job\":\"%s\"}", id);
    if (it->cancel && g_cancel_sent != it->id) {
        g_cancel_sent = it->id;
        (void)call(smb ? "/api/smb/cancel" : "/api/jobs/cancel", body, reply, err);
    }
    st = call(smb ? "/api/smb/job" : "/api/jobs/status", body, reply, err);
    if (st == 404 || (st != 200 && !strcmp(err, "unknown_job"))) {
        if (it->step == 0) drop_stage(it);
        cq_finish(it->id, it->cancel ? CQ_CANCELLED : CQ_FAILED, "job_lost", (int64_t)time(NULL));
        return;
    }
    if (st != 200) return; /* passing trouble (the daemon starting): read again next tick */
    if (webui_json_str(reply, strlen(reply), "state", state, sizeof state) != 1) return;
    (void)webui_json_u64(reply, strlen(reply), "bytes_done", &done);
    (void)webui_json_u64(reply, strlen(reply), "bytes_total", &total);
    if (!strcmp(state, "running")) {
        cq_progress(it->id, done, total);
        return;
    }
    if (!strcmp(state, "done")) {
        if (it->kind == CQ_EXTRACT && it->step == 0 && !strncmp(it->src, "smb://", 6)) {
            /* the archive is on the console: now it is unpacked */
            cq_set_job(it->id, "", 1);
            it->step = 1;
            stop_seen(it);
            if (!it->cancel) extract_step(it, reply);
            else {
                drop_stage(it);
                cq_finish(it->id, CQ_CANCELLED, NULL, (int64_t)time(NULL));
            }
            return;
        }
        if (it->kind == CQ_EXTRACT) drop_stage(it); /* whatever "free" left of our copy */
        if (it->kind == CQ_INSTALL && it->step == 0) {
            /* the package is on the console: now the install */
            cq_set_job(it->id, "", 1);
            it->step = 1;
            stop_seen(it);
            if (!it->cancel) install_step(it, reply);
            else {
                drop_stage(it);
                cq_finish(it->id, CQ_CANCELLED, NULL, (int64_t)time(NULL));
            }
            return;
        }
        if (it->kind == CQ_INSTALL && it->rename[0]) name_note(it, reply, smb);
        cq_finish(it->id, CQ_DONE, NULL, (int64_t)time(NULL));
        return;
    }
    /* failed or cancelled: the cause is the job's error (a share copy) or message (an operation) */
    if (webui_json_str(reply, strlen(reply), smb ? "error" : "message", err, sizeof err) != 1 || !err[0]) {
        snprintf(err, sizeof err, "%s", !strcmp(state, "cancelled") ? "cancelled" : "failed");
    } else if (it->kind == CQ_INSTALL && it->step == CQ_STEP_STREAM && !it->cancel && cq_stream_falls_back(err)) {
        /* kept whole: its cause goes to the log (fall_back) */
        fall_back(it, reply, err);
        return;
    } else if (strncmp(err, "pkg_install_busy_by", 19) != 0) {
        /* (the device that installs is kept: the page names it while the item waits) */
        char *cut = strpbrk(err, ": ");
        if (cut) *cut = '\0';
    }
    /* Another install runs (the app's, through the installer daemon, the install lock or a lease on
     * the install slot): wait for it, never fail (#1073). */
    if (it->kind == CQ_INSTALL && it->step >= 1 && !it->cancel && cq_install_waits(err)) {
        if (cq_wait(it->id, err, mono_ms() + BUSY_RETRY_MS)) drop_stage(it);
        return;
    }
    if (it->step == 0 || it->kind == CQ_EXTRACT) drop_stage(it);
    cq_finish(it->id, !strcmp(state, "cancelled") || it->cancel ? CQ_CANCELLED : CQ_FAILED, err, (int64_t)time(NULL));
}

static void *runner(void *arg) {
    cq_item_t *it = malloc(sizeof *it);
    char *reply = malloc(REPLY_MAX);
    (void)arg;
    proc_name_set_self("ps5upload-queue");
    if (!it || !reply) {
        fprintf(stderr, "queue: out of memory; the queue does not run\n");
        free(it);
        free(reply);
        return NULL;
    }
    for (;;) {
        reply[0] = '\0';
        if (cq_running(it)) watch(it, reply);
        else if (!power_phase_falling_asleep() && cq_take_next(it, (int64_t)time(NULL), mono_ms())) begin(it, reply);
        save();
        sleep_ms(TICK_MS);
    }
    return NULL;
}

static void start_once(void) {
    pthread_t t;
    pthread_attr_t attr;
    load();
    if (pthread_attr_init(&attr) != 0) return;
    (void)pthread_attr_setstacksize(&attr, 256u * 1024u);
    (void)pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    if (pthread_create(&t, &attr, runner, NULL) != 0) fprintf(stderr, "queue: runner did not start\n");
    pthread_attr_destroy(&attr);
}

void webui_queue_start(void) { (void)pthread_once(&g_once, start_once); }

/* ---- routes ---- */

static void send_err(int fd, int status, const char *token) {
    char buf[96];
    snprintf(buf, sizeof buf, "{\"error\":\"%s\"}", token);
    webui_send_json(fd, status, buf);
}

static int id_of(const char *b, size_t n, uint32_t *id) {
    uint64_t v = 0;
    if (webui_json_u64(b, n, "id", &v) != 1 || !v || v > UINT32_MAX) return -1;
    *id = (uint32_t)v;
    return 0;
}

/* Whether Stop can cancel a taken install on the console: looked up once (dlopen + dlsym, no
 * Sony call), the first time the page reads the queue. */
static void probe_console_stop(void) { cq_set_console_stop(install_cancel_available(NULL, 0)); }

void webui_queue_get(const char *b, size_t n, uint8_t *out, int fd) {
    char *json = malloc(FILE_MAX);
    uint64_t rev = 0;
    int k;
    (void)out;
    if (!b || webui_json_u64(b, n, "rev", &rev) != 1) rev = 0;
    webui_queue_start();
    probe_console_stop();
    if (!json) {
        send_err(fd, 500, "out_of_memory");
        return;
    }
    k = cq_json_since(json, FILE_MAX, (int64_t)time(NULL), rev);
    if (k < 0) send_err(fd, 500, "too_long");
    else webui_send(fd, 200, "application/json", json, (size_t)k);
    free(json);
}

void webui_queue_add(const char *b, size_t n, uint8_t *out, int fd) {
    char kind[16], *src = malloc(CQ_PATH_MAX), *dest = malloc(CQ_PATH_MAX), *key = malloc(CQ_KEY_MAX), name[CQ_NAME_MAX];
    char rename[CQ_NAME_MAX], clean[CQ_NAME_MAX];
    long id;
    int k, replace = 0, rename_all = 0, has_rename, more = 0;
    (void)out;
    webui_queue_start();
    if (!src || !dest || !key) {
        send_err(fd, 500, "out_of_memory");
        goto done;
    }
    if (webui_json_str(b, n, "kind", kind, sizeof kind) != 1 || (strcmp(kind, "copy") && strcmp(kind, "install") && strcmp(kind, "extract")) ||
        webui_json_str(b, n, "src", src, CQ_PATH_MAX) != 1 || (src[0] != '/' && strncmp(src, "smb://", 6))) {
        send_err(fd, 400, "bad_request");
        goto done;
    }
    if (webui_json_str(b, n, "dest", dest, CQ_PATH_MAX) != 1) dest[0] = '\0';
    if (strcmp(kind, "install") && dest[0] != '/') {
        send_err(fd, 400, "bad_dest");
        goto done;
    }
    if (webui_json_str(b, n, "name", name, sizeof name) != 1) name[0] = '\0';
    if (webui_json_str(b, n, "key", key, CQ_KEY_MAX) != 1) key[0] = '\0';
    /* "replace":true (an install): the installed game is removed first (#1073) */
    if (webui_json_bool(b, n, "replace", &replace) < 0) {
        send_err(fd, 400, "bad_replace");
        goto done;
    }
    /* "more":true: another one follows at once (a game's add-ons), so the file is written with the
     * last one, or by the runner's next tick, not once for each */
    if (webui_json_bool(b, n, "more", &more) < 0) {
        send_err(fd, 400, "bad_request");
        goto done;
    }
    /* "rename":"..",["rename_all":true] (an install from a share, #1140): Name on the PS5, made in
     * what the console reads; the file on the share stays as it is */
    has_rename = webui_json_str(b, n, "rename", rename, sizeof rename);
    if (has_rename < 0 || webui_json_bool(b, n, "rename_all", &rename_all) < 0) {
        send_err(fd, 400, "bad_rename");
        goto done;
    }
    clean[0] = '\0';
    if (has_rename == 1 && rename[0]) {
        char why[160];
        if (strcmp(kind, "install") || strncmp(src, "smb://", 6)) {
            send_err(fd, 400, "bad_rename");
            goto done;
        }
        if (pkg_name_clean(rename, clean, sizeof clean, NULL, why, sizeof why) != 0) {
            send_err(fd, 400, "pkg_name_refused");
            goto done;
        }
    }
    id = cq_add(!strcmp(kind, "copy") ? CQ_COPY : !strcmp(kind, "extract") ? CQ_EXTRACT : CQ_INSTALL, src, dest, name, key,
                replace, (int64_t)time(NULL));
    /* the last ask counts for a pending one (an install asked again without a rename drops it) */
    if (id > 0 && !strcmp(kind, "install") && !strncmp(src, "smb://", 6)) (void)cq_set_rename((uint32_t)id, clean, rename_all);
    if (id == 0) send_err(fd, 409, "queue_full");
    else if (id < 0) send_err(fd, 400, "bad_request");
    else {
        char json[48];
        k = snprintf(json, sizeof json, "{\"id\":%ld}", id);
        webui_send(fd, 200, "application/json", json, (size_t)k);
        if (!more) save();
    }
done:
    free(src);
    free(dest);
    free(key);
}

/* Stop for an install Sony has taken, confirmed on the page (`"console":true`, #1017): the console
 * cancels its download task and deletes what it installed so far; the item ends as cancelled with
 * its job. Refused, with nothing changed, when this console cannot (console_stop off) or Sony
 * refused a step (the cause and Sony's code are in the answer and the helper's log). */
static void cancel_on_console(uint32_t id, int fd) {
    ic_result_t r;
    char buf[160];
    if (!cq_console_stop()) {
        send_err(fd, 409, "install_unstoppable");
        return;
    }
    if (webui_pkg_console_cancel(NULL, NULL, &r) != 0) {
        fprintf(stderr, "queue: item %lu: the console did not cancel its install (%s, 0x%08X)\n", (unsigned long)id,
                r.cause, (unsigned)r.rc);
        snprintf(buf, sizeof buf, "{\"error\":\"console_cancel_failed\",\"cause\":\"%s\",\"rc\":\"0x%08X\"}", r.cause,
                 (unsigned)r.rc);
        webui_send_json(fd, 409, buf);
        return;
    }
    fprintf(stderr, "queue: item %lu: cancelled on the console (task %d)\n", (unsigned long)id, (int)r.task);
    (void)cq_cancel_taken(id);
    webui_send_json(fd, 200, "{\"console_cancelled\":true}");
    save();
}

void webui_queue_cancel(const char *b, size_t n, uint8_t *out, int fd) {
    cq_item_t *was;
    uint32_t id;
    int rc, staged, console = 0;
    (void)out;
    if (id_of(b, n, &id) != 0) {
        send_err(fd, 400, "bad_id");
        return;
    }
    (void)webui_json_bool(b, n, "console", &console);
    /* An install from a share that waits for the console (another install runs) has its package
     * staged already: removed with it. It was left behind: a whole package on the internal
     * drive until the helper's next start found it a day old. */
    was = malloc(sizeof *was);
    staged = was && cq_get(id, was) && was->state == CQ_PENDING && was->dest[0];
    /* a running item's job is stopped by the runner on its next tick */
    rc = cq_cancel(id, NULL);
    if (rc == 1 && staged) drop_stage(was);
    free(was);
    if (rc == 0) send_err(fd, 404, "unknown_item");
    else if (rc == -2 && console) cancel_on_console(id, fd);
    else if (rc == -2) send_err(fd, 409, "install_unstoppable");
    else if (rc < 0) send_err(fd, 409, "ended");
    else {
        webui_send_json(fd, 200, "{}");
        save();
    }
}

void webui_queue_top(const char *b, size_t n, uint8_t *out, int fd) {
    uint32_t id;
    (void)out;
    if (id_of(b, n, &id) != 0) {
        send_err(fd, 400, "bad_id");
        return;
    }
    if (!cq_top(id)) send_err(fd, 409, "not_pending");
    else {
        webui_send_json(fd, 200, "{}");
        save();
    }
}

void webui_queue_clear(const char *b, size_t n, uint8_t *out, int fd) {
    char json[32];
    int k;
    (void)b;
    (void)n;
    (void)out;
    k = snprintf(json, sizeof json, "{\"cleared\":%d}", cq_clear_finished());
    webui_send(fd, 200, "application/json", json, (size_t)k);
    save();
}

void webui_queue_dismiss(const char *b, size_t n, uint8_t *out, int fd) {
    uint32_t id;
    int rc;
    (void)out;
    if (id_of(b, n, &id) != 0) {
        send_err(fd, 400, "bad_id");
        return;
    }
    rc = cq_dismiss(id);
    if (rc == 0) send_err(fd, 404, "unknown_item");
    else if (rc < 0) send_err(fd, 409, "not_ended");
    else {
        webui_send_json(fd, 200, "{}");
        save();
    }
}

void webui_queue_pause(const char *b, size_t n, uint8_t *out, int fd) {
    int paused = 0;
    (void)out;
    if (webui_json_bool(b, n, "paused", &paused) != 1) {
        send_err(fd, 400, "bad_paused");
        return;
    }
    webui_queue_start();
    cq_set_paused(paused, "");
    webui_send_json(fd, 200, "{}");
    save();
}

int webui_queue_json(char *out, size_t cap) {
    probe_console_stop();
    return cq_json_apps(out, cap, (int64_t)time(NULL));
}
