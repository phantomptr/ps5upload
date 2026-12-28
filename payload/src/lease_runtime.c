/* The lease table, the console journal and the library cache wired to the running helper
 * (lease_runtime.h). Console only: it reads the AVA1 job table, the SMB daemon, the installer
 * daemon and the mesh. Everything slow runs outside every lock (the lease table's mutex is a leaf);
 * the reads that touch another process are cached for a moment, because each lease check gathers
 * them. */
#include "lease_runtime.h"
#include "fs_jobs.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#include "archive_extract.h"
#include "ava1_app_gen.h"
#include "ava1_data.h"
#include "ava1_gen.h"
#include "ava1_op.h"
#include "ava1_server.h"
#include "ava1_wire.h"
#include "console_convert.h"
#include "console_events.h"
#include "console_tasks.h"
#include "library_manifest.h"
#include "mesh.h"
#include "storage_cleanup.h"
#include "webui_codec.h"
#include "webui_pkg.h"
#include "webui_smb.h"

#define NOTED_MAX 32
#define NOTE_GRACE_MS 3000u    /* a job noted before it shows in the job table */
#define DAEMON_CACHE_MS 3000u  /* the installer daemon's status */
#define SMB_CACHE_MS 2000u     /* the SMB daemon's job list */
#define TICK_MIN_MS 900u
#define SEEN_MAX 48
#define JOBS_OUT_MAX (64u * 1024u)
#define RUN_MAX 64

static const uint8_t k_page_id[32] = "ps5upload-console-webui";

static uint64_t mono_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000u + (uint64_t)ts.tv_nsec / 1000000u;
}

static void to_hex(const uint8_t *k, size_t n, char *out) {
    static const char h[] = "0123456789abcdef";
    size_t i;
    for (i = 0; i < n; i++) {
        out[2 * i] = h[k[i] >> 4];
        out[2 * i + 1] = h[k[i] & 15];
    }
    out[2 * n] = 0;
}

static int from_hex(const char *s, uint8_t *out, size_t n) {
    size_t i;
    if (strlen(s) != 2 * n) return -1;
    for (i = 0; i < n; i++) {
        unsigned v;
        if (sscanf(s + 2 * i, "%2x", &v) != 1) return -1;
        out[i] = (uint8_t)v;
    }
    return 0;
}

static const char *base_name(const char *p) {
    const char *s = strrchr(p, '/');
    return s && s[1] ? s + 1 : p;
}

/* ---- hooks for the table ---- */

static int hook_online(char (*out)[65], int max) {
    ava1_online_t *on;
    int n, i;
    if (max > 64) max = 64;
    if (!(on = calloc((size_t)max, sizeof *on))) return 0;
    n = ava1_server_online(on, max);
    for (i = 0; i < n; i++) to_hex(on[i].key, 32, out[i]);
    free(on);
    return n;
}

static int hook_name(const char *hex, char *out, size_t cap) {
    uint8_t key[32];
    mesh_engine_t e;
    if (from_hex(hex, key, 32) != 0) return 0;
    if (mesh_engine_info(key, &e) != 1 || !e.name[0]) return 0;
    return snprintf(out, cap, "%s", e.name);
}

/* ---- jobs the guard let start (lease_guard.c) ---- */

typedef struct {
    int used;
    uint8_t id[16];
    lease_op_t op;
    char src[AVA1_MAX_PATH + 1], dest[AVA1_MAX_PATH + 1];
    char device[65];
    uint64_t at;
    int done; /* the operation said it ended (#1101): holds nothing from then on */
} noted_t;

typedef struct {
    int used;
    char id[40];
    char read_key[LEASE_KEY_MAX], write_key[LEASE_KEY_MAX], change_key[LEASE_KEY_MAX];
    char label[LEASE_LABEL_MAX];
    uint64_t at;
} smb_noted_t;

static pthread_mutex_t g_note_mu = PTHREAD_MUTEX_INITIALIZER; /* a leaf too: memory only */
static noted_t g_noted[NOTED_MAX];
static smb_noted_t g_smb[16];

static void on_job_note(const uint8_t id[16], lease_op_t op, const char *src, const char *dest, const char *dev) {
    int i, pick = 0;
    uint64_t oldest = UINT64_MAX;
    pthread_mutex_lock(&g_note_mu);
    for (i = 0; i < NOTED_MAX; i++) {
        if (!g_noted[i].used) {
            pick = i;
            break;
        }
        if (g_noted[i].at < oldest) {
            oldest = g_noted[i].at;
            pick = i;
        }
    }
    memset(&g_noted[pick], 0, sizeof g_noted[pick]);
    g_noted[pick].used = 1;
    memcpy(g_noted[pick].id, id, 16);
    g_noted[pick].op = op;
    snprintf(g_noted[pick].src, sizeof g_noted[pick].src, "%s", src ? src : "");
    snprintf(g_noted[pick].dest, sizeof g_noted[pick].dest, "%s", dest ? dest : "");
    snprintf(g_noted[pick].device, sizeof g_noted[pick].device, "%s", dev ? dev : "");
    g_noted[pick].at = mono_ms();
    pthread_mutex_unlock(&g_note_mu);
}

/* Under g_note_mu: the oldest delete still held for `path`, as its request named it, or -1. */
static int noted_delete(const char *path) {
    int i, pick = -1;
    for (i = 0; i < NOTED_MAX; i++) {
        const noted_t *t = &g_noted[i];
        if (!t->used || t->done || t->op != LEASE_OP_DELETE || strcmp(t->src, path) != 0) continue;
        if (pick < 0 || t->at < g_noted[pick].at) pick = i;
    }
    return pick;
}

/* A delete ended (fs_jobs.c): its note holds nothing from now on, and its lease leaves the table at
 * once, not at the next refresh (#1101). The oldest delete still held for that path: two deletes of
 * one path end in the order they started. */
static void on_delete_done(const char *path) {
    int pick;
    char job[33];
    pthread_mutex_lock(&g_note_mu);
    pick = noted_delete(path);
    if (pick >= 0) {
        g_noted[pick].done = 1;
        to_hex(g_noted[pick].id, 16, job);
    }
    pthread_mutex_unlock(&g_note_mu);
    if (pick >= 0) (void)leases_drop_job(job);
}

void lease_runtime_smb_note(const char *job_id, const char *read_key, const char *write_key, const char *change_key,
                            const char *label) {
    int i, pick = 0;
    uint64_t oldest = UINT64_MAX;
    if (!job_id || !*job_id) return;
    pthread_mutex_lock(&g_note_mu);
    for (i = 0; i < 16; i++) {
        if (!g_smb[i].used) {
            pick = i;
            break;
        }
        if (g_smb[i].at < oldest) {
            oldest = g_smb[i].at;
            pick = i;
        }
    }
    memset(&g_smb[pick], 0, sizeof g_smb[pick]);
    g_smb[pick].used = 1;
    snprintf(g_smb[pick].id, sizeof g_smb[pick].id, "%s", job_id);
    snprintf(g_smb[pick].read_key, sizeof g_smb[pick].read_key, "%s", read_key ? read_key : "");
    snprintf(g_smb[pick].write_key, sizeof g_smb[pick].write_key, "%s", write_key ? write_key : "");
    snprintf(g_smb[pick].change_key, sizeof g_smb[pick].change_key, "%s", change_key ? change_key : "");
    snprintf(g_smb[pick].label, sizeof g_smb[pick].label, "%s", label ? label : "");
    g_smb[pick].at = mono_ms();
    pthread_mutex_unlock(&g_note_mu);
    lease_runtime_tick_soon();
}

/* Titles and names of the page's installs, by package path (a job the guard noted). */
static struct {
    char path[AVA1_MAX_PATH + 1];
    char title[16];
    char name[96];
    char *parts; /* heap: more files it reads, one per line; "" = their folder; NULL = none */
} g_inst[4];

void lease_runtime_install_info(const char *path, const char *title_id, const char *name) {
    static unsigned next;
    unsigned i;
    if (!path) return;
    pthread_mutex_lock(&g_note_mu);
    i = next++ % 4;
    snprintf(g_inst[i].path, sizeof g_inst[i].path, "%s", path);
    snprintf(g_inst[i].title, sizeof g_inst[i].title, "%s", title_id ? title_id : "");
    snprintf(g_inst[i].name, sizeof g_inst[i].name, "%s", name ? name : "");
    free(g_inst[i].parts);
    g_inst[i].parts = NULL;
    pthread_mutex_unlock(&g_note_mu);
    lease_runtime_tick_soon();
    leases_refresh();
}

void lease_runtime_install_parts(const char *path, const char *paths) {
    int i;
    char *copy = strdup(paths ? paths : "");
    if (!path || !copy) {
        free(copy);
        return;
    }
    pthread_mutex_lock(&g_note_mu);
    for (i = 0; i < 4 && copy; i++)
        if (!strcmp(g_inst[i].path, path)) {
            free(g_inst[i].parts);
            g_inst[i].parts = copy;
            copy = NULL;
        }
    pthread_mutex_unlock(&g_note_mu);
    free(copy);
    lease_runtime_tick_soon();
    leases_refresh();
}

static int add_impl(lease_implicit_t *out, int *n, int max, const char *key, int mode, const char *dev,
                    const char *surface, const char *job, const char *label);

/* Under g_note_mu. The keys of the other files the install of `path` reads. */
static void inst_parts(lease_implicit_t *out, int *n, int max, const char *path, const char *device,
                       const char *surface, const char *job, const char *label) {
    char key[LEASE_KEY_MAX];
    const char *p, *e;
    int i;
    for (i = 0; i < 4; i++)
        if (g_inst[i].path[0] && !strcmp(g_inst[i].path, path)) break;
    if (i == 4 || !g_inst[i].parts) return;
    if (!g_inst[i].parts[0]) {
        snprintf(key, sizeof key, "path:%.*s", (int)(strrchr(path, '/') - path), path);
        add_impl(out, n, max, key, LEASE_READ, device, surface, job, label);
        return;
    }
    for (p = g_inst[i].parts; (e = strchr(p, '\n')) != NULL; p = e + 1) {
        snprintf(key, sizeof key, "path:%.*s", (int)(e - p), p);
        add_impl(out, n, max, key, LEASE_READ, device, surface, job, label);
    }
}

/* Under g_note_mu. */
static int inst_info(const char *path, char *title, size_t tcap, char *name, size_t ncap) {
    int i;
    for (i = 0; i < 4; i++)
        if (g_inst[i].path[0] && !strcmp(g_inst[i].path, path)) {
            snprintf(title, tcap, "%s", g_inst[i].title);
            snprintf(name, ncap, "%s", g_inst[i].name);
            return 1;
        }
    return 0;
}

/* ---- cached reads of other processes ---- */

static pthread_mutex_t g_cache_mu = PTHREAD_MUTEX_INITIALIZER;
static char *g_smb_jobs;      /* the daemon's {"jobs":[...]} */
static uint64_t g_smb_at;
static int g_daemon_busy;     /* the installer daemon serves an install */
static char g_daemon_title[16];
static uint64_t g_daemon_at;

/* connect() bounded to `ms`. SO_SNDTIMEO does not limit connect() on FreeBSD: a daemon whose
 * backlog is full makes the kernel retry the SYN for over a minute. The socket is back in
 * blocking mode on success. 0 or -1. */
static int connect_bounded(int s, const struct sockaddr_in *a, int ms) {
    int fl = fcntl(s, F_GETFL, 0);
    if (fl < 0 || fcntl(s, F_SETFL, fl | O_NONBLOCK) != 0) return -1;
    int rc = connect(s, (const struct sockaddr *)a, sizeof *a);
    if (rc != 0 && errno == EINPROGRESS) {
        struct pollfd pfd;
        pfd.fd = s;
        pfd.events = POLLOUT;
        pfd.revents = 0;
        rc = -1;
        if (poll(&pfd, 1, ms) > 0) {
            int soerr = 0;
            socklen_t sl = sizeof soerr;
            if (getsockopt(s, SOL_SOCKET, SO_ERROR, &soerr, &sl) == 0 && soerr == 0) rc = 0;
        }
    }
    if (rc != 0 || fcntl(s, F_SETFL, fl) != 0) return -1;
    return 0;
}

/* One line to the installer daemon, without ever starting it. 0 and the reply, or -1. */
static int daemon_status(char *reply, size_t cap) {
    struct sockaddr_in a;
    struct timeval tv = { 1, 0 };
    const char req[] = "{\"op\":\"status\"}\n";
    size_t got = 0;
    int s = socket(AF_INET, SOCK_STREAM, 0);
    if (s < 0) return -1;
    memset(&a, 0, sizeof a);
    a.sin_family = AF_INET;
    a.sin_port = htons(WEBUI_INSTALLER_PORT);
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    (void)setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
    (void)setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof tv);
    if (connect_bounded(s, &a, 1000) != 0 || send(s, req, sizeof req - 1, MSG_NOSIGNAL) < 0) {
        close(s);
        return -1;
    }
    while (got + 1 < cap) {
        ssize_t n = recv(s, reply + got, cap - 1 - got, 0);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) break;
        got += (size_t)n;
        if (memchr(reply, '\n', got)) break;
    }
    close(s);
    reply[got] = 0;
    return got ? 0 : -1;
}

static void refresh_daemon(void) {
    char r[512], title[16] = "";
    int busy = 0;
    uint64_t now = mono_ms();
    pthread_mutex_lock(&g_cache_mu);
    if (g_daemon_at && now - g_daemon_at < DAEMON_CACHE_MS) {
        pthread_mutex_unlock(&g_cache_mu);
        return;
    }
    g_daemon_at = now;
    pthread_mutex_unlock(&g_cache_mu);
    /* {"op":"status"} answers {"ok":true,"busy":bool,"title_id":..} from a daemon that has it; an
     * older one answers bad_request, which says nothing (no implicit install lease then: the
     * apps and the page take theirs explicitly). */
    if (daemon_status(r, sizeof r) == 0) {
        size_t n = strlen(r);
        if (webui_json_bool(r, n, "busy", &busy) != 1) busy = 0;
        if (webui_json_str(r, n, "title_id", title, sizeof title) != 1) title[0] = 0;
    }
    pthread_mutex_lock(&g_cache_mu);
    g_daemon_busy = busy;
    snprintf(g_daemon_title, sizeof g_daemon_title, "%s", title);
    pthread_mutex_unlock(&g_cache_mu);
}

/* The SMB daemon's job list (a copy, heap; NULL when it cannot be read). */
static char *smb_jobs(void) {
    char *r = NULL;
    uint64_t now = mono_ms();
    int fresh;
    pthread_mutex_lock(&g_cache_mu);
    fresh = g_smb_at && now - g_smb_at < SMB_CACHE_MS;
    if (fresh && g_smb_jobs) r = strdup(g_smb_jobs);
    pthread_mutex_unlock(&g_cache_mu);
    if (fresh) return r;
    {
        int any;
        pthread_mutex_lock(&g_note_mu);
        any = 0;
        for (int i = 0; i < 16; i++) any |= g_smb[i].used;
        pthread_mutex_unlock(&g_note_mu);
        /* nobody noted an SMB job: do not wake the daemon for nothing */
        r = any ? webui_smb_pc_jobs() : NULL;
    }
    pthread_mutex_lock(&g_cache_mu);
    free(g_smb_jobs);
    g_smb_jobs = r ? strdup(r) : NULL;
    g_smb_at = now;
    pthread_mutex_unlock(&g_cache_mu);
    return r;
}

/* The state of SMB job `id` in a daemon list: 1 running, 0 ended or unknown. */
static int smb_running(const char *list, const char *id) {
    const char *p;
    char pat[64];
    if (!list) return 0;
    snprintf(pat, sizeof pat, "\"job\":\"%s\"", id);
    p = strstr(list, pat);
    if (!p) {
        /* a stream install's serve session is listed as {"id":<session>,"kind":"serve","state":"serving"} */
        snprintf(pat, sizeof pat, "\"id\":\"%s\"", id);
        p = strstr(list, pat);
        if (!p) return 0;
        p = strstr(p, "\"state\":\"");
        return p && !strncmp(p + 9, "serving", 7);
    }
    p = strstr(p, "\"state\":\"");
    return p && !strncmp(p + 9, "running", 7);
}

/* ---- implicit leases ---- */

static int add_impl(lease_implicit_t *out, int *n, int max, const char *key, int mode, const char *dev,
                    const char *surface, const char *job, const char *label) {
    if (*n >= max || !key || !*key) return 0;
    if (lease_req_fill(&out[*n].req, key, mode, 0) != 0) return 0;
    memset(&out[*n].owner, 0, sizeof out[*n].owner);
    snprintf(out[*n].owner.device, sizeof out[*n].owner.device, "%s", dev && *dev ? dev : LEASE_DEVICE_CONSOLE);
    snprintf(out[*n].owner.surface, sizeof out[*n].owner.surface, "%s", surface);
    snprintf(out[*n].owner.job, sizeof out[*n].owner.job, "%s", job ? job : "");
    snprintf(out[*n].label, sizeof out[*n].label, "%s", label ? label : "");
    (*n)++;
    return 1;
}

/* Running jobs of every owner: ids into run[] (state running). */
/* The jobs the table shows running into `run`, and those it shows finished into `done` (#1101). */
static int running_jobs(uint8_t (*run)[16], int max, uint8_t (*done)[16], int *ndone) {
    uint8_t *res = malloc(JOBS_OUT_MAX);
    size_t ol = 0;
    ava1_job_list_result_t r;
    ava1_r_t it;
    ava1_job_entry_t e;
    int n = 0;
    if (!res) return 0;
    if (ava1_jobs_list_all(k_page_id, res, JOBS_OUT_MAX, &ol) == AVA1_STATUS_OK &&
        ava1_job_list_result_decode(res, ol, &r) == 0) {
        ava1_r_init(&it, r.jobs, r.jobs_len);
        while (n < max && ava1_job_entry_next(&it, &e) == 1)
            if (e.state == 0) memcpy(run[n++], e.job_id, 16);
            else if (*ndone < max) memcpy(done[(*ndone)++], e.job_id, 16);
    }
    free(res);
    return n;
}

static int hook_implicit(lease_implicit_t *out, int max) {
    char (*roots)[AVA1_MAX_PATH + 1] = calloc(8, sizeof *roots);
    uint8_t (*run)[16] = calloc(RUN_MAX, 16);
    uint8_t (*done)[16] = calloc(RUN_MAX, 16);
    int ndone = 0;
    char key[LEASE_KEY_MAX], label[LEASE_LABEL_MAX], dev[65], *smb;
    int n = 0, nr, nrun, i, j;
    ava1_online_t on[4];
    int non;
    if (!roots || !run || !done) {
        free(roots);
        free(run);
        free(done);
        return -1;
    }
    /* uploads: who sends them is not in the job table; with one device online it is that one */
    non = ava1_server_online(on, 4);
    if (non == 1) to_hex(on[0].key, 32, dev);
    else dev[0] = 0;
    nr = ava1_data_upload_roots(roots, 8);
    for (i = 0; i < nr; i++) {
        snprintf(key, sizeof key, "path:%s", roots[i]);
        snprintf(label, sizeof label, "Uploading %s", base_name(roots[i]));
        add_impl(out, &n, max, key, LEASE_WRITE, dev[0] ? dev : "unknown", "app", "", label);
    }
    /* jobs the guard let start, while they run (or just started) */
    nrun = running_jobs(run, RUN_MAX, done, &ndone);
    pthread_mutex_lock(&g_note_mu);
    for (i = 0; i < NOTED_MAX; i++) {
        noted_t *t = &g_noted[i];
        char job[33];
        int running = 0, finished = 0, live;
        if (!t->used) continue;
        for (j = 0; j < nrun && !running; j++) running = !memcmp(run[j], t->id, 16);
        for (j = 0; j < ndone && !finished; j++) finished = !memcmp(done[j], t->id, 16);
        live = !t->done && leases_note_live(mono_ms() - t->at, NOTE_GRACE_MS, running, finished);
        if (!live) {
            t->used = 0;
            continue;
        }
        to_hex(t->id, 16, job);
        {
            const char *surface = !strcmp(t->device, LEASE_DEVICE_CONSOLE) ? "minion" : "app";
            switch (t->op) {
            case LEASE_OP_DELETE:
                snprintf(key, sizeof key, "path:%s", t->src);
                snprintf(label, sizeof label, "Deleting %s", base_name(t->src));
                add_impl(out, &n, max, key, LEASE_CHANGE, t->device, surface, job, label);
                break;
            case LEASE_OP_MOVE:
            case LEASE_OP_COPY:
                snprintf(label, sizeof label, "%s %s", t->op == LEASE_OP_MOVE ? "Moving" : "Copying", base_name(t->src));
                snprintf(key, sizeof key, "path:%s", t->src);
                add_impl(out, &n, max, key, t->op == LEASE_OP_MOVE ? LEASE_CHANGE : LEASE_READ, t->device, surface, job,
                         label);
                snprintf(key, sizeof key, "path:%s", t->dest);
                add_impl(out, &n, max, key, LEASE_WRITE, t->device, surface, job, label);
                break;
            case LEASE_OP_INSTALL: {
                char tid[16] = "", nm[96] = "";
                (void)inst_info(t->src, tid, sizeof tid, nm, sizeof nm);
                snprintf(label, sizeof label, "Installing %s", nm[0] ? nm : base_name(t->src));
                add_impl(out, &n, max, "slot:install", LEASE_EXCLUSIVE, t->device, surface, job, label);
                snprintf(key, sizeof key, "path:%s", t->src);
                add_impl(out, &n, max, key, LEASE_READ, t->device, surface, job, label);
                inst_parts(out, &n, max, t->src, t->device, surface, job, label);
                if (tid[0]) {
                    snprintf(key, sizeof key, "title:%s", tid);
                    add_impl(out, &n, max, key, LEASE_EXCLUSIVE, t->device, surface, job, label);
                }
                break;
            }
            default:
                break;
            }
        }
    }
    pthread_mutex_unlock(&g_note_mu);
    /* the SMB daemon's jobs the page started */
    smb = smb_jobs();
    pthread_mutex_lock(&g_note_mu);
    for (i = 0; i < 16; i++) {
        smb_noted_t *t = &g_smb[i];
        char job[48];
        if (!t->used) continue;
        if (!(mono_ms() - t->at < NOTE_GRACE_MS || smb_running(smb, t->id))) {
            t->used = 0;
            continue;
        }
        snprintf(job, sizeof job, "smb:%s", t->id);
        add_impl(out, &n, max, t->read_key, LEASE_READ, LEASE_DEVICE_CONSOLE, "minion", job, t->label);
        add_impl(out, &n, max, t->write_key, LEASE_WRITE, LEASE_DEVICE_CONSOLE, "minion", job, t->label);
        add_impl(out, &n, max, t->change_key, LEASE_CHANGE, LEASE_DEVICE_CONSOLE, "minion", job, t->label);
    }
    pthread_mutex_unlock(&g_note_mu);
    free(smb);
    /* the installer daemon serving an install (whoever asked: an older engine too) */
    refresh_daemon();
    pthread_mutex_lock(&g_cache_mu);
    if (g_daemon_busy) {
        add_impl(out, &n, max, "slot:install", LEASE_EXCLUSIVE, "unknown", "helper", "inst:daemon", "Installing");
        if (g_daemon_title[0]) {
            snprintf(key, sizeof key, "title:%s", g_daemon_title);
            add_impl(out, &n, max, key, LEASE_EXCLUSIVE, "unknown", "helper", "inst:daemon", "Installing");
        }
    }
    pthread_mutex_unlock(&g_cache_mu);
    /* the helper's own singletons */
    if (console_convert_building())
        add_impl(out, &n, max, "slot:convert", LEASE_EXCLUSIVE, LEASE_DEVICE_CONSOLE, "minion", "convert", "Converting");
    if (sc_apply_running())
        add_impl(out, &n, max, "slot:cleanup", LEASE_EXCLUSIVE, LEASE_DEVICE_CONSOLE, "minion", "cleanup", "Cleaning up");
    if (archive_extract_running())
        add_impl(out, &n, max, "slot:extract", LEASE_EXCLUSIVE, LEASE_DEVICE_CONSOLE, "minion", "extract", "Extracting");
    free(roots);
    free(run);
    free(done);
    return n;
}

/* ---- events ---- */

static void on_lease_event(const char *kind, const char *fields) { cev_emit(kind, fields); }

typedef struct {
    int used;
    uint8_t id[16];
    uint8_t kind;
    uint64_t bytes, files;
    int alive;
} seen_t;

static seen_t g_seen[SEEN_MAX];
static pthread_mutex_t g_tick_mu = PTHREAD_MUTEX_INITIALIZER;
static uint64_t g_tick_at;
static volatile int g_tick_soon;

void lease_runtime_tick_soon(void) { g_tick_soon = 1; }

static const char *job_kind(uint8_t k) {
    switch (k) {
    case 1: return "upload";
    case 2: return "download";
    case 3: return "copy";
    default: return "other";
    }
}

/* What ended: a job that wrote under a library root changes that library. */
static void job_ended(const uint8_t id[16]) {
    int i;
    pthread_mutex_lock(&g_note_mu);
    for (i = 0; i < NOTED_MAX; i++) {
        noted_t *t = &g_noted[i];
        char a[AVA1_MAX_PATH + 1], b[AVA1_MAX_PATH + 1];
        lease_op_t op;
        if (!t->used || memcmp(t->id, id, 16) != 0) continue;
        snprintf(a, sizeof a, "%s", t->src);
        snprintf(b, sizeof b, "%s", t->dest);
        op = t->op;
        pthread_mutex_unlock(&g_note_mu);
        if (op != LEASE_OP_COPY && op != LEASE_OP_INSTALL && a[0]) libman_touched(NULL, a);
        if (b[0]) libman_touched(NULL, b);
        return;
    }
    pthread_mutex_unlock(&g_note_mu);
}

static void observe_jobs(void) {
    uint8_t *res = malloc(JOBS_OUT_MAX);
    size_t ol = 0;
    ava1_job_list_result_t r;
    ava1_r_t it;
    ava1_job_entry_t e;
    char data[CEV_DATA_MAX], hex[33];
    int i;
    if (!res) return;
    if (ava1_jobs_list_all(k_page_id, res, JOBS_OUT_MAX, &ol) != AVA1_STATUS_OK ||
        ava1_job_list_result_decode(res, ol, &r) != 0) {
        free(res);
        return;
    }
    (void)ctasks_observe(res, ol, mono_ms());
    for (i = 0; i < SEEN_MAX; i++) g_seen[i].alive = 0;
    ava1_r_init(&it, r.jobs, r.jobs_len);
    while (ava1_job_entry_next(&it, &e) == 1) {
        seen_t *s = NULL;
        int free_i = -1;
        for (i = 0; i < SEEN_MAX; i++) {
            if (g_seen[i].used && !memcmp(g_seen[i].id, e.job_id, 16)) s = &g_seen[i];
            else if (!g_seen[i].used && free_i < 0) free_i = i;
        }
        to_hex(e.job_id, 16, hex);
        if (!s) {
            if (e.state != 0 || free_i < 0) continue; /* only what we saw start is reported */
            s = &g_seen[free_i];
            memset(s, 0, sizeof *s);
            s->used = 1;
            memcpy(s->id, e.job_id, 16);
            s->kind = e.kind;
            snprintf(data, sizeof data, "\"id\":\"%s\",\"kind\":\"%s\",\"name\":\"\",\"surface\":\"%s\",\"device\":\"%s\"", hex,
                     job_kind(e.kind), ctasks_known(e.job_id) ? "minion" : "app",
                     ctasks_known(e.job_id) ? LEASE_DEVICE_CONSOLE : "");
            cev_emit("task.started", data);
        }
        s->alive = 1;
        if (e.state == 0) {
            if (e.bytes_done != s->bytes || e.files_done != s->files) {
                s->bytes = e.bytes_done;
                s->files = e.files_done;
                snprintf(data, sizeof data,
                         "\"id\":\"%s\",\"bytes_done\":%llu,\"bytes_total\":%llu,\"files_done\":%u,\"files_total\":%u", hex,
                         (unsigned long long)e.bytes_done, (unsigned long long)e.bytes_total, (unsigned)e.files_done,
                         (unsigned)e.files_total);
                cev_emit("task.progress", data);
            }
        } else {
            snprintf(data, sizeof data, "\"id\":\"%s\",\"state\":\"%s\"", hex, e.state == 1 ? "done" : "failed");
            cev_emit("task.ended", data);
            job_ended(e.job_id);
            s->used = 0;
        }
    }
    for (i = 0; i < SEEN_MAX; i++) {
        if (!g_seen[i].used || g_seen[i].alive) continue;
        to_hex(g_seen[i].id, 16, hex);
        snprintf(data, sizeof data, "\"id\":\"%s\",\"state\":\"gone\"", hex);
        cev_emit("task.ended", data);
        job_ended(g_seen[i].id);
        g_seen[i].used = 0;
    }
    free(res);
}

void lease_runtime_tick(void) {
    uint64_t now = mono_ms();
    if (pthread_mutex_trylock(&g_tick_mu) != 0) return;
    if (!g_tick_soon && g_tick_at && now - g_tick_at < TICK_MIN_MS) {
        pthread_mutex_unlock(&g_tick_mu);
        return;
    }
    g_tick_soon = 0;
    g_tick_at = now;
    observe_jobs();
    leases_refresh();
    pthread_mutex_unlock(&g_tick_mu);
}

/* ---- the mesh lock aliases ---- */

typedef struct {
    int used;
    char name[LEASE_KEY_MAX];
    char device[65];
    char client[48];
    uint64_t id;
} alias_t;

static alias_t g_alias[32];

static int is_alias(const char *name) { return !strcmp(name, "install") || !strncmp(name, "write:", 6); }

/* A lock's holder as a lease owner: the console's own page (Minion, which takes the mesh "install"
 * lock with the page's key) is device "console", client "page", so the page's own install check
 * passes its own turn; any other caller is its key in hex. */
static void alias_owner(const uint8_t caller[32], const char *client, char dev[65], char *cl, size_t cap) {
    if (!memcmp(caller, k_page_id, 32)) {
        snprintf(dev, 65, "%s", LEASE_DEVICE_CONSOLE);
        snprintf(cl, cap, "page");
        return;
    }
    to_hex(caller, 32, dev);
    snprintf(cl, cap, "%s", client && *client ? client : "mesh");
}

static alias_t *alias_find(const char *name, const char *dev, const char *client) {
    int i;
    for (i = 0; i < 32; i++)
        if (g_alias[i].used && !strcmp(g_alias[i].name, name) && !strcmp(g_alias[i].device, dev) &&
            !strcmp(g_alias[i].client, client))
            return &g_alias[i];
    return NULL;
}

int lease_runtime_mesh_before(const uint8_t caller[32], const char *body, size_t n, char *out, size_t cap) {
    char op[16], name[LEASE_KEY_MAX], label[LEASE_LABEL_MAX], client[48], dev[65];
    uint64_t ttl = LEASE_TTL_DEFAULT_S, id = 0;
    lease_req_t r;
    lease_owner_t o;
    lease_hit_t hit;
    alias_t *a;
    int got, k;
    if (!caller || webui_json_str(body, n, "op", op, sizeof op) != 1 ||
        webui_json_str(body, n, "name", name, sizeof name) != 1 || !is_alias(name) || strcmp(op, "take") != 0)
        return -1;
    {
        int force = 0;
        (void)webui_json_bool(body, n, "force", &force);
        if (force) return -1; /* a takeover goes to the mesh, which logs it */
    }
    if (webui_json_str(body, n, "owner", client, sizeof client) != 1) client[0] = 0;
    if (webui_json_str(body, n, "label", label, sizeof label) != 1) label[0] = 0;
    (void)webui_json_u64(body, n, "ttl", &ttl);
    memset(&o, 0, sizeof o);
    alias_owner(caller, client, dev, o.client, sizeof o.client);
    pthread_mutex_lock(&g_note_mu);
    a = alias_find(name, dev, client);
    id = a ? a->id : 0;
    pthread_mutex_unlock(&g_note_mu);
    snprintf(o.device, sizeof o.device, "%s", dev);
    snprintf(o.surface, sizeof o.surface, "%s", !strcmp(dev, LEASE_DEVICE_CONSOLE) ? "minion" : "app");
    if (id && leases_renew(id, &o, (uint32_t)ttl)) return -1; /* renewing its own: the mesh answers */
    if (lease_req_fill(&r, name, 0, 0) != 0) return -1;
    got = leases_take(&r, 1, &o, label, (uint32_t)ttl, 0, &id, &hit, NULL, 0, NULL);
    if (got == 1) {
        pthread_mutex_lock(&g_note_mu);
        a = alias_find(name, dev, client);
        if (!a) {
            int i;
            /* a free entry, else one whose lease is gone (a client that crashed or let its lock
             * lapse never releases it: the table would fill for good, and a later mesh release
             * could not find its lease) */
            for (i = 0; i < 32 && g_alias[i].used; i++) {
            }
            for (int j = 0; i == 32 && j < 32; j++)
                if (!leases_fence_ok(g_alias[j].id)) i = j;
            if (i < 32) a = &g_alias[i];
        }
        if (a) {
            a->used = 1;
            snprintf(a->name, sizeof a->name, "%s", name);
            snprintf(a->device, sizeof a->device, "%s", dev);
            snprintf(a->client, sizeof a->client, "%s", client);
            a->id = id;
        }
        pthread_mutex_unlock(&g_note_mu);
        return -1;
    }
    if (got != 0) return -1; /* a full table: the mesh decides, as before */
    /* The page's own install holds slot:install through its job's implicit lease (noted when the
     * job started, before the job takes the mesh "install" lock as This PS5): its own work, not
     * someone else's, so the mesh answers. Refusing here refused every page install with
     * "pkg_install_busy_by: This PS5" (13.1.0 integration of the sync layer with #1073). */
    if (!strcmp(dev, LEASE_DEVICE_CONSOLE) && !strcmp(hit.owner.device, LEASE_DEVICE_CONSOLE)) {
        /* Only that one job of the console's and nobody else: a device whose lease sits behind the
         * page's in the table (taken in the moment between a check and a job's note) still refuses. */
        lease_hit_t other;
        if (leases_only_own_job(&r, 1, &o, &hit, &other)) return -1;
        hit = other;
    }
    /* someone else holds it here: the same answer the mesh gives (older apps read by_name) */
    {
        char bn[160], lb[260];
        const char *by = strlen(hit.owner.device) == 64 ? hit.owner.device
                                                       : "0000000000000000000000000000000000000000000000000000000000000000";
        (void)webui_json_escape(bn, sizeof bn, hit.device_name, strlen(hit.device_name));
        (void)webui_json_escape(lb, sizeof lb, hit.label, strlen(hit.label));
        k = snprintf(out, cap, "{\"ok\":true,\"got\":false,\"same_device\":%s,\"by\":\"%s\",\"by_name\":\"%s\",\"label\":\"%s\",\"until\":0,\"token\":\"%s\"}",
                     !strcasecmp(by, dev) ? "true" : "false", by, bn, lb, hit.token ? hit.token : "");
    }
    return k < 0 || (size_t)k >= cap ? -1 : k;
}

void lease_runtime_mesh_after(const uint8_t caller[32], const char *body, size_t n, const char *reply) {
    char op[16], name[LEASE_KEY_MAX], client[48], dev[65];
    alias_t *a;
    uint64_t id = 0;
    int got = 0;
    if (!caller || webui_json_str(body, n, "op", op, sizeof op) != 1 ||
        webui_json_str(body, n, "name", name, sizeof name) != 1 || !is_alias(name))
        return;
    if (webui_json_str(body, n, "owner", client, sizeof client) != 1) client[0] = 0;
    {
        char cl[48];
        alias_owner(caller, client, dev, cl, sizeof cl);
    }
    if (!strcmp(op, "take") && reply && webui_json_bool(reply, strlen(reply), "got", &got) == 1 && got) return;
    /* a release, or the mesh said no: the lease goes too */
    pthread_mutex_lock(&g_note_mu);
    a = alias_find(name, dev, client);
    if (a) {
        id = a->id;
        a->used = 0;
    }
    pthread_mutex_unlock(&g_note_mu);
    if (id) (void)leases_release(id, NULL);
}

/* ---- console-held leases ---- */

uint64_t lease_runtime_console_take(const char *const *keys, const int *modes, int n, const char *client,
                                    const char *label, lease_hit_t *hit) {
    lease_req_t *r = calloc(LEASE_KEYS_PER_TAKE, sizeof *r);
    lease_owner_t o;
    uint64_t id = 0;
    int i, k = 0;
    if (!r) return 0;
    for (i = 0; i < n && k < LEASE_KEYS_PER_TAKE; i++)
        if (keys[i] && keys[i][0] && lease_req_fill(&r[k], keys[i], modes[i], 0) == 0) k++;
    memset(&o, 0, sizeof o);
    snprintf(o.device, sizeof o.device, "%s", LEASE_DEVICE_CONSOLE);
    snprintf(o.surface, sizeof o.surface, "minion");
    snprintf(o.client, sizeof o.client, "%s", client ? client : "helper");
    snprintf(o.job, sizeof o.job, "%s", client ? client : "");
    if (k && leases_take(r, k, &o, label, LEASE_TTL_MAX_S, 0, &id, hit, NULL, 0, NULL) != 1) id = 0;
    free(r);
    return id;
}

void lease_runtime_console_renew(uint64_t id) {
    lease_owner_t o;
    memset(&o, 0, sizeof o);
    snprintf(o.device, sizeof o.device, "%s", LEASE_DEVICE_CONSOLE);
    if (id) (void)leases_renew(id, &o, LEASE_TTL_MAX_S);
}

void lease_runtime_console_release(uint64_t id) {
    if (id) (void)leases_release(id, NULL);
}

/* ---- the rest ---- */

int lease_runtime_may_write(const char *path) {
    lease_req_t r;
    lease_hit_t h;
    char key[LEASE_KEY_MAX];
    if (!path || snprintf(key, sizeof key, "path:%s", path) >= (int)sizeof key) return 1;
    if (lease_req_fill(&r, key, LEASE_WRITE, 0) != 0) return 1;
    (void)h;
    /* a write meets a change (refused) and another write (allowed, the apps warn). The quick
     * check: AVA1 calls may_write with its job-table locks held, and the implicit hook reads that
     * table. */
    return leases_check_quick(&r, 1) != LEASE_CONFLICT;
}

int lease_runtime_may_delete(const char *path, const char *asked) {
    lease_req_t r;
    lease_owner_t self;
    char key[LEASE_KEY_MAX];
    int own;
    if (!path || snprintf(key, sizeof key, "path:%s", path) >= (int)sizeof key) return 1;
    if (lease_req_fill(&r, key, LEASE_WRITE, 0) != 0) return 1;
    memset(&self, 0, sizeof self);
    pthread_mutex_lock(&g_note_mu);
    own = asked ? noted_delete(asked) : -1;
    if (own >= 0) {
        to_hex(g_noted[own].id, 16, self.job);
        snprintf(self.device, sizeof self.device, "%s", g_noted[own].device);
    }
    pthread_mutex_unlock(&g_note_mu);
    return leases_check_quick_self(&r, 1, own >= 0 ? &self : NULL) != LEASE_CONFLICT;
}

int lease_runtime_list_json(char *out, size_t cap) {
    return leases_call(LEASE_DEVICE_CONSOLE, "{\"op\":\"list\"}", 13, out, cap);
}

const char *lease_runtime_caps_json(void) {
    return "{\"leases\":1,\"events\":1,\"library\":1,\"installer\":1,\"gpu_decrypt\":1}";
}

static uint64_t wall_now(void) { return mesh_wall_ms(); }

void lease_runtime_start(void) {
    lease_runtime_t rt;
    uint64_t base = wall_now();
    memset(&rt, 0, sizeof rt);
    rt.online = hook_online;
    rt.implicit = hook_implicit;
    rt.name = hook_name;
    leases_set_runtime(&rt);
    leases_reset(base);
    leases_set_event_hook(on_lease_event);
    cev_reset(base, base ^ (uint64_t)getpid());
    cev_set_tick(lease_runtime_tick);
    cev_set_titles_hook(ctasks_titles_changed); /* Minion's titles_rev moves with titles.changed */
    lease_guard_set_job_note(on_job_note);
    fsj_set_delete_done(on_delete_done);
    mesh_set_lock_hooks(lease_runtime_mesh_before, lease_runtime_mesh_after);
    libman_set_rescan(webui_library_rescan);
}
