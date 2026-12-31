/* See smbd_jobs.h. */
#include "smbd_jobs.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include "smbd_library.h"
#include "smbd_log.h"
#include "smbd_proto.h"
#include "davfs.h"

#define JOB_STACK (512u * 1024u)
/* Room a copy leaves on the console's disk beyond what it writes. */
#define JOB_SPACE_MARGIN (64ull * 1024ull * 1024ull)

typedef enum { ST_FREE = 0, ST_RUNNING, ST_DONE, ST_FAILED, ST_CANCELLED } job_state_t;

typedef struct {
    job_state_t state;
    job_kind_t kind;
    char id[33];
    rconn_t conn;
    rfs_cert_t cert; /* a TLS server's certificate when the job failed on it */
    char info[48];   /* rfs_info: "SMB 3.1.1", "FTPS TLS1.2 MLSD" */
    char src[SMBP_PATH_MAX];
    char dst[SMBP_PATH_MAX];
    int overwrite;
    int read_ahead; /* the copy reads ahead on a second thread (#1017; Minion's setting, on by default) */
    int err;
    char failed[SMBP_PATH_MAX];
    char detail[160];
    unsigned dialect;
    time_t started;
    time_t ended;
    copy_progress_t pr;
} job_t;

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static job_t g_jobs[SMBD_JOBS_MAX];

static const char *kind_name(job_kind_t k) {
    return k == JOB_DOWN ? "download" : k == JOB_UP ? "upload" : k == JOB_REMOVE ? "remove" : "scan";
}

static const char *state_name(job_state_t s) {
    switch (s) {
    case ST_RUNNING: return "running";
    case ST_DONE: return "done";
    case ST_CANCELLED: return "cancelled";
    default: return "failed";
    }
}

static void *job_main(void *arg) {
    job_t *j = arg;
    xfs_t smb, local;
    unsigned chunk = 0, win = 0, win_slots = 0;
    int rc;
    smbd_name_thread();
    j->conn.cancel = &j->pr.cancel; /* a cancel ends the connection's waits too */
    localfs_init(&local);
    memset(&smb, 0, sizeof smb);
    if (j->kind == JOB_SCAN_LOCAL) {
        lib_limits_t lim;
        memset(&lim, 0, sizeof lim); /* 0: the LIB_* default */
        lim.entries_max = LIB_CONSOLE_ENTRIES_MAX;
        rc = lib_scan(&local, j->dst, SMBD_LIB_CONSOLE_ROOTS, SMBD_LIB_CONSOLE_SKIP, SMBD_LIB_DIR, &lim, &j->pr);
    } else if ((rc = rfs_open(&smb, &j->conn, j->detail, sizeof j->detail, &j->cert)) == 0) {
        copy_opts_t o;
        memset(&o, 0, sizeof o);
        j->dialect = rfs_dialect(&smb);
        rfs_info(&smb, j->info, sizeof j->info);
        chunk = smb.ops->chunk ? (unsigned)smb.ops->chunk(&smb) : 0;
        /* 0: the server takes no multi-credit reads, so no window (one read at a time) */
        win = smb.ops->read_window && j->read_ahead ? (unsigned)smb.ops->read_window(&smb) : 0;
        if (j->kind == JOB_DOWN && win) {
            if (j->conn.proto == RP_WEBDAV || j->conn.proto == RP_WEBDAVS) {
                int conns = davfs_conns_effective(j->conn.dav_conns);
                o.window_blocks = copy_window_slots((unsigned)conns);
            }
            /* Other protocols keep the default window. This is also the real count for the log. */
            win_slots = copy_window_slots(o.window_blocks);
        }
        o.overwrite = j->overwrite;
        o.thread_start = smbd_name_thread; /* a big file's reader thread (smbd_copy.h) */
        /* Minion's "Faster copy from network shares" (#1017, on unless turned off): a second thread
         * reads each file, with several reads in flight from a share that takes multi-credit reads
         * (smbd_copy.h). Off (the kill switch), each file is read and written on this thread, one
         * read at a time, as before 13.0.9. */
        o.no_pipe = !j->read_ahead;
        if (j->kind == JOB_DOWN) {
            o.skip_mac_metadata = 1;
            o.space_margin = JOB_SPACE_MARGIN;
            rc = copy_run(&smb, j->src, &local, j->dst, &o, &j->pr, j->failed, sizeof j->failed);
        } else if (j->kind == JOB_UP) {
            rc = copy_run(&local, j->src, &smb, j->dst, &o, &j->pr, j->failed, sizeof j->failed);
        } else if (j->kind == JOB_SCAN_SMB) {
            xstat_t st;
            /* A start folder that is not there is reported (not_found), not skipped into an
             * empty "complete" result; the share's top ("") needs no check. */
            if (j->src[0] && (rc = smb.ops->stat(&smb, j->src, &st)) == 0 && st.kind != XK_DIR) rc = XE_NOT_DIR;
            if (rc == 0) rc = lib_scan(&smb, j->dst, j->src, NULL, SMBD_LIB_DIR, NULL, &j->pr);
        } else {
            rc = copy_remove_tree(&smb, j->src, &j->pr);
        }
        rfs_close(&smb);
    }
    rconn_clear(&j->conn);
    pthread_mutex_lock(&g_mu);
    j->err = rc;
    j->state = rc == 0 ? ST_DONE : (rc == XE_CANCELLED || j->pr.cancel) ? ST_CANCELLED : ST_FAILED;
    j->ended = time(NULL);
    /* Logged before the lock goes: once ended, the slot may be handed to the next job. A copy also
     * says how fast it went and how it read (#1017: which step of a slow install is slow). */
    if (j->kind == JOB_DOWN || j->kind == JOB_UP) {
        long long secs = (long long)(j->ended - j->started);
        unsigned long long mib10 = secs > 0 ? (unsigned long long)(j->pr.bytes_done * 10ull / 1048576ull / (unsigned long long)secs) : 0;
        smbd_log("job %s %s %s: %s%s%s (%llu bytes, %u files, %u reconnects, %lld s, %llu.%llu MiB/s, %s, %u KiB reads, "
                 "read-ahead %s, window %u x %u KiB)",
                 j->id, kind_name(j->kind), state_name(j->state), rc ? smbp_err_token(rc) : "ok", j->failed[0] ? " at " : "",
                 j->failed, (unsigned long long)j->pr.bytes_done, (unsigned)j->pr.files_done, (unsigned)j->pr.reconnects, secs,
                 mib10 / 10, mib10 % 10, j->info[0] ? j->info : rfs_proto_name(j->conn.proto), chunk / 1024u, j->read_ahead ? "on" : "off",
                 win_slots, j->kind == JOB_DOWN ? win / 1024u : 0u);
    } else {
        smbd_log("job %s %s %s: %s%s%s (%llu bytes, %u files, %u reconnects)", j->id, kind_name(j->kind),
                 state_name(j->state), rc ? smbp_err_token(rc) : "ok", j->failed[0] ? " at " : "", j->failed,
                 (unsigned long long)j->pr.bytes_done, (unsigned)j->pr.files_done, (unsigned)j->pr.reconnects);
    }
    pthread_mutex_unlock(&g_mu);
    return NULL;
}

static int running_locked(void) {
    int i, n = 0;
    for (i = 0; i < SMBD_JOBS_MAX; i++)
        if (g_jobs[i].state == ST_RUNNING) n++;
    return n;
}

int jobs_running(void) {
    int n;
    pthread_mutex_lock(&g_mu);
    n = running_locked();
    pthread_mutex_unlock(&g_mu);
    return n;
}

/* A free slot, else the oldest finished one (the page reads a job's end within seconds). */
static job_t *slot_locked(void) {
    job_t *best = NULL;
    int i;
    time_t now = time(NULL);
    for (i = 0; i < SMBD_JOBS_MAX; i++) {
        job_t *j = &g_jobs[i];
        if (j->state == ST_FREE) return j;
        if (j->state != ST_RUNNING && now - j->ended >= SMBD_JOB_KEEP_S) return j;
        if (j->state != ST_RUNNING && (!best || j->ended < best->ended)) best = j;
    }
    return best;
}

int jobs_start(job_kind_t kind, const rconn_t *c, const char *src, const char *dst, int overwrite, int read_ahead,
               char id[33]) {
    pthread_attr_t at;
    pthread_t th;
    job_t *j;
    uint8_t raw[16];
    int i, rc;
    pthread_mutex_lock(&g_mu);
    if (running_locked() >= SMBD_JOBS_RUNNING_MAX || !(j = slot_locked())) {
        pthread_mutex_unlock(&g_mu);
        return XE_BUSY;
    }
    if (kind == JOB_SCAN_SMB || kind == JOB_SCAN_LOCAL) {
        for (i = 0; i < SMBD_JOBS_MAX; i++) {
            const job_t *o = &g_jobs[i];
            if (o->state == ST_RUNNING && (o->kind == JOB_SCAN_SMB || o->kind == JOB_SCAN_LOCAL) && strcmp(o->dst, dst) == 0) {
                pthread_mutex_unlock(&g_mu);
                return XE_BUSY;
            }
        }
    }
    memset(j, 0, sizeof *j);
    arc4random_buf(raw, sizeof raw);
    for (i = 0; i < 16; i++) snprintf(j->id + 2 * i, 3, "%02x", raw[i]);
    j->kind = kind;
    j->conn = *c;
    /* FTP and WebDAV servers get the desktop app's 30 s a step (a NAS spinning a disk up) */
    j->conn.timeout_s = c->proto == RP_SMB ? 15 : 30;
    j->conn.cancel = NULL;
    snprintf(j->src, sizeof j->src, "%s", src);
    snprintf(j->dst, sizeof j->dst, "%s", dst ? dst : "");
    j->overwrite = overwrite;
    j->read_ahead = read_ahead ? 1 : 0;
    j->started = time(NULL);
    j->state = ST_RUNNING;
    memcpy(id, j->id, 33);
    pthread_attr_init(&at);
    pthread_attr_setstacksize(&at, JOB_STACK);
    pthread_attr_setdetachstate(&at, PTHREAD_CREATE_DETACHED);
    rc = pthread_create(&th, &at, job_main, j);
    pthread_attr_destroy(&at);
    if (rc != 0) {
        rconn_clear(&j->conn);
        memset(j, 0, sizeof *j);
        pthread_mutex_unlock(&g_mu);
        return XE_NOMEM;
    }
    pthread_mutex_unlock(&g_mu);
    smbd_log("job %s %s started", id, kind_name(kind));
    return 0;
}

static job_t *find_locked(const char *id) {
    int i;
    for (i = 0; i < SMBD_JOBS_MAX; i++)
        if (g_jobs[i].state != ST_FREE && strcmp(g_jobs[i].id, id) == 0) return &g_jobs[i];
    return NULL;
}

static void status_locked(const job_t *j, sj_buf_t *b) {
    char cur[sizeof j->pr.current];
    memcpy(cur, j->pr.current, sizeof cur);
    cur[sizeof cur - 1] = '\0';
    sj_raw(b, "{");
    sj_kv_str(b, 0, "job", j->id);
    sj_kv_str(b, 1, "kind", kind_name(j->kind));
    sj_kv_str(b, 1, "state", state_name(j->state));
    sj_fmt(b, ",\"bytes_done\":%llu,\"bytes_total\":%llu,\"files_done\":%u,\"files_total\":%u,\"scanning\":%s",
           (unsigned long long)j->pr.bytes_done, (unsigned long long)j->pr.bytes_total, (unsigned)j->pr.files_done,
           (unsigned)j->pr.files_total, j->pr.scanning ? "true" : "false");
    sj_fmt(b, ",\"skipped\":%u", (unsigned)j->pr.skipped);
    sj_fmt(b, ",\"reconnects\":%u,\"dialect\":%u,\"started\":%lld,\"ended\":%lld", (unsigned)j->pr.reconnects, j->dialect,
           (long long)j->started, (long long)(j->state == ST_RUNNING ? 0 : j->ended));
    {
        /* How long it has run (or ran), on the console's clock, so the page needs no clock of its own
         * (#981). A clock that went back reads 0. */
        time_t end = j->state == ST_RUNNING ? time(NULL) : j->ended;
        sj_fmt(b, ",\"elapsed_s\":%lld", (long long)(end > j->started ? end - j->started : 0));
    }
    sj_kv_str(b, 1, "current", cur);
    sj_kv_str(b, 1, "src", j->src);
    sj_kv_str(b, 1, "dest", j->dst);
    if (j->state == ST_RUNNING || j->state == ST_DONE) {
        sj_raw(b, ",\"error\":null");
    } else {
        sj_kv_str(b, 1, "error", smbp_err_token(j->err ? j->err : XE_CANCELLED));
    }
    sj_kv_str(b, 1, "failed", j->failed);
    sj_kv_str(b, 1, "detail", j->detail);
    if (j->kind != JOB_SCAN_LOCAL) {
        char lk[SMBP_HOST_MAX + SMBP_PATH_MAX + 64];
        sj_kv_str(b, 1, "proto", rfs_proto_name(j->conn.proto));
        sj_kv_str(b, 1, "info", j->info);
        /* the share path the job works on, as a lease key (leases.h: the helper's implicit leases) */
        jobs_lease_key(&j->conn, j->kind == JOB_UP ? j->dst : j->src, lk, sizeof lk);
        sj_kv_str(b, 1, "lease_key", lk);
        if (j->cert.fingerprint[0] && (j->err == XE_HOST_KEY_UNKNOWN || j->err == XE_HOST_KEY_CHANGED))
            sj_kv_str(b, 1, "fingerprint", j->cert.fingerprint);
    }
    sj_raw(b, "}");
}

int jobs_status(const char *id, sj_buf_t *b) {
    job_t *j;
    pthread_mutex_lock(&g_mu);
    j = find_locked(id);
    if (j) status_locked(j, b);
    pthread_mutex_unlock(&g_mu);
    return j ? 0 : XE_NOT_FOUND;
}

void jobs_list(sj_buf_t *b) {
    int i, first = 1;
    pthread_mutex_lock(&g_mu);
    sj_raw(b, "{\"jobs\":[");
    for (i = 0; i < SMBD_JOBS_MAX; i++) {
        if (g_jobs[i].state == ST_FREE) continue;
        if (!first) sj_raw(b, ",");
        first = 0;
        status_locked(&g_jobs[i], b);
    }
    sj_raw(b, "]}");
    pthread_mutex_unlock(&g_mu);
}

int jobs_cancel(const char *id) {
    job_t *j;
    pthread_mutex_lock(&g_mu);
    j = find_locked(id);
    if (j && j->state == ST_RUNNING) j->pr.cancel = 1;
    pthread_mutex_unlock(&g_mu);
    return j ? 0 : XE_NOT_FOUND;
}

void jobs_cancel_all(void) {
    int i;
    pthread_mutex_lock(&g_mu);
    for (i = 0; i < SMBD_JOBS_MAX; i++)
        if (g_jobs[i].state == ST_RUNNING) g_jobs[i].pr.cancel = 1;
    pthread_mutex_unlock(&g_mu);
}

static void lower_into(char *out, size_t cap, size_t *at, const char *s) {
    for (; *s && *at + 1 < cap; s++) {
        char ch = *s;
        out[(*at)++] = ch >= 'A' && ch <= 'Z' ? (char)(ch - 'A' + 'a') : ch;
    }
    out[*at] = '\0';
}

void jobs_lease_key(const rconn_t *c, const char *path, char *out, size_t cap) {
    size_t at = 0;
    const char *share;
    int k;
    if (!cap) return;
    k = snprintf(out, cap, "share:%s://", c->proto == RP_WEBDAVS ? "webdavs" : rfs_proto_name(c->proto));
    if (k < 0 || (size_t)k >= cap) {
        out[0] = '\0';
        return;
    }
    at = (size_t)k;
    lower_into(out, cap, &at, c->host);
    share = c->proto == RP_SMB ? c->share
            : (c->proto == RP_WEBDAV || c->proto == RP_WEBDAVS) ? c->base
            : c->from_root ? "" : "~";
    while (*share == '/') share++;
    lower_into(out, cap, &at, "/");
    lower_into(out, cap, &at, share);
    {
        size_t n = strlen(out);
        while (n > 0 && out[n - 1] == '/' && n > 6) out[--n] = '\0';
        at = n;
    }
    if (path && *path) {
        lower_into(out, cap, &at, "/");
        /* the path keeps its case for FTP and WebDAV servers, which are case-sensitive; leases.h
         * compares share keys case-insensitively anyway */
        for (; *path && at + 1 < cap; path++) out[at++] = *path;
        out[at] = '\0';
    }
}
