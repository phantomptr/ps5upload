/* AVA1 on the console: identity and peers under /data/ps5upload/ava, the launching
 * engine trusted through the ELF's trust slot. Pairing opens by itself for 5 minutes
 * only while nothing is paired; otherwise a paired device opens it (pairing.open). */
#include "rpc_fail_log.h"
#include "ava1_glue.h"
#include "power_phase.h"
#include "proc_identity.h"
#include "app_dump.h"
#include "archive_extract.h"
#include "console_convert.h"
#include "console_download.h"

#include <errno.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

#include "ava1_aead.h"
#include "ava1_data.h"
#include "ava1_ends.h"
#include "ava1_events.h"
#include "ava1_app_gen.h"
#include "ava1_journal.h"
#include "ava1_noise.h"
#include "ava1_server.h"
#include "ava1_store.h"
#include "ava1_trust.h"
#include "ava1_thread.h"
#include "config.h"
#include "mesh.h"
#include "console_events.h"
#include "lease_runtime.h"
#include "webui_codec.h"
#include "leases.h"
#include "fs_jobs.h"
#include "webui_pkg.h"
#include "mgmt_rpc.h"
#include "cross_device.h"
#include "path_policy.h" /* payload/include, not next to the AVA1 sources */
#include "monocypher.h"
#include "ps5_firmware.h"
#include "runtime.h"

#define AVA1_DIR "/data/ps5upload/ava"
#define AVA1_JOBS AVA1_DIR "/jobs"
/* The job event log a bug report reads with fs.read, so outside AVA1_DIR: fs.read refuses the
 * trust store's folder, and the log's old place there (AVA1_DIR "/events.log") could never be
 * read. ava1_events.c rolls it at 1 MiB into ".old" beside it, like the helper's other logs. */
#define AVA1_EVENTS_PATH "/data/ps5upload/ava1_events.log"

/* Set once, before the server starts (so before any rpc call): the data layer is running.
 * Without it the data plane's methods are unknown here, matching the missing CAP. */
static int g_data_on;

/* Data-plane jobs (upload root, download root, job.copy source and destination) walk trees, so they refuse the
 * trust store AND its ancestors (path_policy.h: path_tree_op_refused). */
static int write_allowed(const char *p, int free_to_change) {
    /* ...and no new write where a delete, move or install holds it (leases.h): the upload or copy
     * would land in a folder that is going away. Checked when a job opens, never per chunk. */
    const char *why = !is_path_allowed(p)       ? "not a folder the helper writes to"
                      : path_tree_op_refused(p) ? "the helper's own protected folder"
                      : !free_to_change ? "a delete, move or install is using it"
                                                    : NULL;
    if (why) {
        /* #1101: the refusal used to leave no trace on the PS5; the log names the rule and the
         * folder's real path (a link or a mount can resolve somewhere the path does not say) */
        char real[PATH_MAX];
        fprintf(stderr, "[ava1] write refused: %s (%s, real path %s)\n", p, why,
                realpath(p, real) ? real : strerror(errno));
    }
    return why == NULL;
}

static int may_write(const char *p) { return write_allowed(p, lease_runtime_may_write(p)); }

/* fs_jobs.c asks this when a delete starts: its own lease is not in its way (#1101). */
static int may_delete(const char *p, const char *asked) { return write_allowed(p, lease_runtime_may_delete(p, asked)); }

/* The same rule fs.read uses (runtime.c mgmt_fs_read_allowed): the writable allowlist, the avatar
 * and inserted-disc (#497) read-only carve-outs, or a system partition read when the peer asked for
 * an unsafe read. Until 7.1.20 this re-spelled the rule without the carve-outs, so the browser could
 * list and read /mnt/disc but a download of the same file was refused. */
static int may_read(const char *p, int unsafe_read) {
    if (path_tree_op_refused(p)) return 0;
    return mgmt_fs_read_allowed(p, unsafe_read);
}

/* A folder's size (JOB_OP_TREE_SIZE, fs_jobs.c): fs.read's rule as it is. The store and what is in
 * it are refused there; a folder above the store is sized (the walk skips the store), where
 * may_read refused /, /user, /data and /data/ps5upload outright. */
static int may_size(const char *p) { return mgmt_fs_read_allowed(p, 0); }

/* 1 same device, 0 crosses (refuse: a cross-device rename panics this kernel), -1 unknown.
 * Callers treat anything but 1 as a refusal: unknown is never "same" (review 007 #4). */
static int same_device(const char *from, const char *to_dir) {
    unsigned long long a, b;
    if (xdev_lstat_dev(from, &a) != 0 || xdev_stat_dev(to_dir, &b) != 0) return -1;
    return a == b ? 1 : 0;
}

static void on_pair_request(const char *peer_name, uint32_t code) {
    char msg[160];
    /* The code exists only on this screen (SPEC.md 5.5): the user types it into the app. */
    snprintf(msg, sizeof msg, "PS5Upload pairing: enter %06u in the app (%s)", (unsigned)code, peer_name);
    pop_notification(msg);
}

static void on_log(const char *msg) { fprintf(stderr, "%s\n", msg); }

/* Why a connection the server served ended (#986): every one goes to stderr.log, and the ring a
 * bug report reads keeps them too, except a lane that ended only because its session already had
 * (the session's own record, kept, says why). */
static void on_end(const ava1_end_t *e) {
    char line[AVA1_ENDS_LINE];
    (void)ava1_end_format(e, line, sizeof line);
    fprintf(stderr, "[ava1] connection ended: %s\n", line);
    if (e->lane != 0 && e->reason == AVA1_END_SESSION_ENDED) return;
    ava1_ends_add(line);
}

/* The mesh (mesh.c) answers who may connect and keeps the device list; it reaches the server through
 * these. */
static int mesh_online_hook(mesh_online_t *out, int max) {
    ava1_online_t *on;
    int n, i;
    if (max > MESH_MAX_DEVICES) max = MESH_MAX_DEVICES;
    if (!(on = calloc((size_t)max, sizeof *on))) return 0; /* heap: a worker's stack is small */
    n = ava1_server_online(on, max);
    for (i = 0; i < n; i++) {
        memcpy(out[i].key, on[i].key, 32);
        out[i].ip = on[i].ip;
        memcpy(out[i].name, on[i].name, sizeof out[i].name);
    }
    free(on);
    return n;
}

/* The mesh keeps "last seen" dates and forgets old devices by the calendar, so it reads the wall
 * clock itself (mesh_wall_ms); nothing in AVA1's timing does. */
static const mesh_hooks_t MESH_HOOKS = { mesh_online_hook, ava1_server_forget, mesh_wall_ms, NULL };

static uint64_t mono_us(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000u + (uint64_t)ts.tv_nsec / 1000u;
}

/* crypto.bench: the frame AEAD in use (ava1_seal / ava1_open) on `mib` 1 MiB frames in
 * memory, timed on this console (spec risk table), and which ChaCha20 path it chose. */
static int crypto_bench(const uint8_t *body, uint32_t body_len, uint8_t *out, size_t cap, size_t *out_len) {
    const size_t MIB = 1u << 20;
    ava1_crypto_bench_t q;
    ava1_crypto_bench_result_t r;
    ava1_w_t w;
    uint8_t key[32], mac[16], *buf, *ct;
    const char *backend = ava1_aead_backend();
    uint64_t t0, copy;
    unsigned i, mib;
    int bad = 0;
    if (ava1_crypto_bench_decode(body, body_len, &q) != 0) return AVA1_ERR_PROTOCOL;
    mib = q.mib == 0 ? 1u : (q.mib > 256 ? 256u : q.mib);
    buf = malloc(MIB);
    ct = malloc(MIB);
    if (!buf || !ct) {
        free(buf);
        free(ct);
        return AVA1_ERR_INTERNAL;
    }
    memset(buf, 0x5a, MIB);
    memset(key, 0x11, sizeof key);
    memset(&r, 0, sizeof r);
    t0 = mono_us();
    for (i = 0; i < mib; i++) ava1_seal(key, i, NULL, 0, buf, MIB, mac);
    r.micros = mono_us() - t0;
    /* Opening needs the same frame every round: copy it in, and take the copies' time out. */
    memcpy(ct, buf, MIB);
    t0 = mono_us();
    for (i = 0; i < mib; i++) {
        memcpy(buf, ct, MIB);
        __asm__ __volatile__("" : : "r"(buf) : "memory"); /* keep every copy */
    }
    copy = mono_us() - t0;
    t0 = mono_us();
    for (i = 0; i < mib; i++) {
        memcpy(buf, ct, MIB);
        bad |= ava1_open(key, mib - 1, NULL, 0, buf, MIB, mac);
    }
    r.open_micros = mono_us() - t0;
    r.open_micros = r.open_micros > copy ? r.open_micros - copy : 1;
    free(buf);
    free(ct);
    if (bad) return AVA1_ERR_INTERNAL;
    r.bytes = (uint64_t)mib << 20;
    r.has_open_micros = 1;
    r.has_backend = 1;
    r.backend = (const uint8_t *)backend;
    r.backend_len = (uint16_t)strlen(backend);
    ava1_w_init(&w, out, cap);
    if (ava1_crypto_bench_result_encode(&r, &w) != 0) return AVA1_ERR_INTERNAL;
    *out_len = w.len;
    return AVA1_STATUS_OK;
}

/* The firmware version, from kern.version: the same source as the STATUS frame's
 * ps5_kernel, which the app parses the same way. */
static void read_firmware(char *out, size_t cap) {
    char kv[256];
    size_t len = sizeof kv - 1;
    memset(kv, 0, sizeof kv);
    if (sysctlbyname("kern.version", kv, &len, NULL, 0) != 0) kv[0] = '\0';
    kv[sizeof kv - 1] = '\0';
    ps5_firmware_from_kernel(kv, out, cap);
}

/* A register or unregister that went through: the apps refresh that title (console_events.h). */
static void titles_event(uint16_t method, const uint8_t *body, uint32_t n) {
    ava1_mgmt_text_t q;
    char tid[32];
    if (ava1_mgmt_text_decode(body, n, &q) != 0) return;
    if (webui_json_str((const char *)q.body, q.body_len, "title_id", tid, sizeof tid) != 1) tid[0] = 0;
    cev_titles_changed(tid, method == AVA1_METHOD_APP_REGISTER ? "registered" : "unregistered");
}

/* Whether a request starts something new that a console falling asleep must not be given: programs,
 * mounts, app.db writes, long jobs on a drive. What asks how something goes, ends it or carries it on
 * is still taken: a save restore between its delete and its write, or a copy whose session was lost
 * and that is sent again under its id, must not be cut in half by this. */
static int starts_something(uint16_t method, const uint8_t *body, uint32_t body_len) {
    const uint8_t *id = NULL;
    ava1_job_copy_t copy;
    ava1_job_run_t run;
    ava1_job_t *j;
    switch (method) {
    case AVA1_METHOD_JOB_COPY:
        if (ava1_job_copy_decode(body, body_len, &copy) == 0) id = copy.job_id;
        break;
    case AVA1_METHOD_JOB_RUN:
        if (ava1_job_run_decode(body, body_len, &run) == 0) id = run.job_id;
        break;
    case AVA1_METHOD_C2C_SEND:
    case AVA1_METHOD_DISK_CALIBRATE:
    case AVA1_METHOD_NET_SPEEDTEST:
    case AVA1_METHOD_INDEX_START:
    case AVA1_METHOD_FS_MOUNT:
    case AVA1_METHOD_FS_MOUNT_PKG:
    case AVA1_METHOD_FS_MOUNT_LWFS:
    case AVA1_METHOD_SAVE_MOUNT:
    case AVA1_METHOD_APP_REGISTER:
    case AVA1_METHOD_APP_UNREGISTER:
    case AVA1_METHOD_APP_LAUNCH:
    case AVA1_METHOD_APP_LAUNCH_BROWSER:
    case AVA1_METHOD_APP_RESTORE:
    case AVA1_METHOD_ADDON_UNINSTALL:
    case AVA1_METHOD_INSTALLER_ENSURE:
    case AVA1_METHOD_CLEANUP_SCAN:
    case AVA1_METHOD_CLEANUP_APPLY:
    case AVA1_METHOD_SDK_SCAN:
    case AVA1_METHOD_SDK_PATCH:
    case AVA1_METHOD_TROPHY_FIX:
    case AVA1_METHOD_FOLDER_REBIND:
    case AVA1_METHOD_HOME_RESTART:
    case AVA1_METHOD_SHELL_EXEC: return 1;
    default: return 0;
    }
    if (!id) return 0; /* not readable: the method itself says so */
    j = ava1_job_find(id);
    if (!j) return 1;
    ava1_job_put(j);
    return 0;
}

static int rpc(uint16_t method, const uint8_t *body, uint32_t body_len, uint8_t *out, size_t cap,
               size_t *out_len) {
    static const char version[] = PS5UPLOAD2_VERSION;
    ava1_node_info_t ni;
    ava1_w_t w;
    char firmware[64];
    if (power_phase_falling_asleep() && starts_something(method, body, body_len)) {
        static const char why[] = "falling_asleep: the PS5 is going into rest mode or turning off";
        size_t n = sizeof why - 1;
        if (n > cap) n = cap;
        memcpy(out, why, n);
        *out_len = n;
        return AVA1_ERR_BUSY;
    }
    /* Leases first (leases.h): a delete, rename, move, overwrite, unregister, register or unmount
     * that would pull something from under another surface's work is refused here, whoever asks
     * (the page, an app, an old engine), with ERR_BUSY and a cause every app can show. */
    {
        int g = lease_guard_rpc(method, body, body_len, ava1_server_rpc_peer(), out, cap, out_len);
        if (g >= 0) return g;
    }
    if (method == AVA1_METHOD_APP_REGISTER || method == AVA1_METHOD_APP_UNREGISTER) {
        int rc = mgmt_rpc_dispatch(method, body, body_len, out, cap, out_len);
        if (rc == AVA1_STATUS_OK) titles_event(method, body, body_len);
        return rc;
    }
    /* First, so the data plane's methods win over the fallbacks below. */
    if (g_data_on) {
        int rc = ava1_data_rpc(method, body, body_len, out, cap, out_len);
        if (rc != -1) return rc;
    }
    if (method == AVA1_METHOD_CRYPTO_BENCH) return crypto_bench(body, body_len, out, cap, out_len);
    /* The management methods (4 and up): the management handlers behind the capture sink. An
     * unknown method answers ERR_UNKNOWN_METHOD from there. */
    if (method != AVA1_METHOD_NODE_INFO) return mgmt_rpc_dispatch(method, body, body_len, out, cap, out_len);
    read_firmware(firmware, sizeof firmware);
    memset(&ni, 0, sizeof ni);
    ni.version = (const uint8_t *)version;
    ni.version_len = (uint16_t)(sizeof version - 1);
    ni.platform = (const uint8_t *)"ps5";
    ni.platform_len = 3;
    ni.name = (const uint8_t *)"PS5";
    ni.name_len = 3;
    ni.has_firmware = 1;
    ni.firmware = (const uint8_t *)firmware;
    ni.firmware_len = (uint16_t)strlen(firmware);
    ava1_w_init(&w, out, cap);
    if (ava1_node_info_encode(&ni, &w) != 0) return AVA1_ERR_INTERNAL;
    *out_len = w.len;
    return AVA1_STATUS_OK;
}

/* The AVA1 server's RPC entry (the data plane first, then the management table), for an in-process
 * caller on its own thread: the identity is whatever ava1_server_set_rpc_peer set on that thread. */
int ava1_payload_rpc(uint16_t method, const uint8_t *body, uint32_t body_len, uint8_t *out, size_t cap,
                     size_t *out_len) {
    return rpc(method, body, body_len, out, cap, out_len);
}

/* Every thread the AVA1 library starts names itself first: unnamed, the helper could list as
 * elfldr's "payload.elf" and slip past both reaps (proc_identity.h). */
static void name_ava1_thread(void) { proc_name_set_self(PS5UPLOAD2_PROC_NAME); }

/* A failed request, on its worker's thread: rpc_fail_log.h says which are worth a line. */
static void on_rpc_fail(uint16_t method, int status, const char *cause) {
    static rpc_fail_log_t seen = RPC_FAIL_LOG_INIT;
    struct timespec now;
    unsigned skipped;
    if (clock_gettime(CLOCK_MONOTONIC, &now) != 0) now.tv_sec = 0;
    if (!rpc_fail_wants_line(&seen, method, status, cause, (int64_t)now.tv_sec, &skipped)) return;
    if (skipped) fprintf(stderr, "[ava1] the failure above happened %u more times\n", skipped);
    fprintf(stderr, "[ava1] rpc method %u -> status %d: %s\n", (unsigned)method, status, cause ? cause : "");
}

int ava1_payload_start(void) {
    ava1_server_cfg_t cfg;
    uint8_t launcher[32], token[16];
    memset(&cfg, 0, sizeof cfg);
    ava1_thread_set_start_hook(name_ava1_thread);
    if (mkdir("/data/ps5upload", 0777) != 0 && errno != EEXIST) return -errno;
    if (mkdir(AVA1_DIR, 0777) != 0 && errno != EEXIST) return -errno;
    if (ava1_identity_load_or_create(AVA1_DIR "/identity", &cfg.identity) != 0) return -EIO;
    snprintf(cfg.peers_path, sizeof cfg.peers_path, "%s", AVA1_DIR "/peers");
    snprintf(cfg.name, sizeof cfg.name, "%s", "PS5");
    cfg.port = AVA1_DEFAULT_PORT;
    cfg.ping_every_ms = 2000;
    cfg.dead_after_ms = 12000; /* SPEC.md section 6: the ping stays at 2 s */
    cfg.handshake_ms = 10000;
    cfg.pairing_window_s = 300;
    cfg.on_pair_request = on_pair_request;
    /* 8.0.0: any device that reaches the helper is trusted unless the owner turned on approval or
     * blocked it (mesh.c). The launcher stays trusted through its slot below. */
    if (mesh_start(MESH_DIR, &MESH_HOOKS, PS5UPLOAD2_VERSION) != 0)
        on_log("mesh: cannot create " MESH_DIR "; the device list is kept in memory only");
    /* the lease table, the console journal and the library cache (leases.h): before any call */
    lease_runtime_start();
    cfg.admit_new = mesh_admit;
    cfg.refused = mesh_refused;
    cfg.rpc = rpc;
    cfg.on_rpc_fail = on_rpc_fail;
    cfg.log = on_log;
    ava1_ends_open(AVA1_ENDS_PATH);
    cfg.on_end = on_end;
    {
        ava1_data_cfg_t dc;
        int rc;
        memset(&dc, 0, sizeof dc);
        snprintf(dc.jobs_dir, sizeof dc.jobs_dir, "%s", AVA1_JOBS);
        dc.may_write = may_write;
        fsj_set_may_delete(may_delete);
        dc.may_read = may_read;
        dc.refuse_link = path_tree_op_refused;
        dc.same_device = same_device;
        /* A sender that is there but gets its data slowly: 4 MiB, a large file's piece, takes a server at
         * 0.06 MB/s over a minute, and AVA1's 36 s ended such an upload. One whose connection is gone is
         * parked as before; only one that hangs with its connection up keeps the job this much longer. */
        dc.progress_ms = 180000;
        if (mkdir(AVA1_JOBS, 0777) != 0 && errno != EEXIST) {
            /* Not fatal: the server keeps working without the data plane. */
            on_log("ava1: cannot create the jobs folder; transfers are unavailable");
        } else {
            /* The human-readable job event log a bug report reads (SPEC section 7.3 / Task 9). */
            ava1_events_set_path(AVA1_EVENTS_PATH);
            /* The copies at the old place stopped growing and nothing can read them: removed by
             * their exact names, nothing else in the trust store's folder is touched. */
            (void)unlink(AVA1_DIR "/events.log");
            (void)unlink(AVA1_DIR "/events.log.old");
            ava1_log_event("payload start: data layer up");
            /* Wall time only here: GC compares file mtimes, which are wall-clock. */
            rc = ava1_jobs_gc(AVA1_JOBS, (int64_t)time(NULL), 7 * 86400);
            if (rc < 0)
                /* A GC failure is logged and ignored, never returned: a stale jobs
                 * folder must not stop the payload from starting (the data layer is
                 * its own gate). Runs once, here, on the start path. */
                fprintf(stderr, "ava1: idle-job GC failed (%d); the data layer starts anyway\n", rc);
            else if (rc > 0)
                fprintf(stderr, "ava1: removed %d idle job directories\n", rc);
            if ((rc = ava1_data_start(&dc)) != 0)
                fprintf(stderr, "ava1: data layer did not start (%d); transfers are unavailable\n", rc);
            else {
                cfg.data = ava1_data_hooks();
                /* the data layer's own rules (SPEC.md §18.5), and the read-back of large files on request
                 * (JF_READBACK, SPEC.md §13.5; #783), and the caller's unfinished uploads on request (job.parked,
                 * job.discard and JF_REVERIFY, SPEC.md §7.1.2; #1120) */
                cfg.caps = AVA1_CAP_DATA_PLANE | AVA1_CAP_SHARED_JOBS | AVA1_CAP_READBACK | AVA1_CAP_JOB_RECOVERY;
                g_data_on = 1;
                __atomic_store_n(&fsj_size_may_read, may_size, __ATOMIC_RELEASE);
                fsj_register_ops(); /* job.run: delete, chmod -R, hash, crc32 (the table adds the rest) */
                webui_pkg_register_ops(); /* job.run: the console page's package install */
                archive_extract_register(); /* job.run: an archive extracted on the console */
                console_convert_register(); /* job.run: a game inspected or converted on the console */
                console_download_register(); /* job.run: a link downloaded by the console (Download to PS5) */
                app_dump_register(); /* job.run: a running title dumped to a drive */
            }
        }
    }
    /* The management methods are served when the management handlers' table is installed (main.c does it
     * before this): a client routes management by this bit, not by probing for ERR_UNKNOWN_METHOD. */
    if (mgmt_rpc_installed()) cfg.caps |= AVA1_CAP_MGMT;
    if (ava1_trust_slot_key(launcher) == 0) {
        /* Heap: ava1_peers_t is a few KB, more than this thread's stack should carry. */
        ava1_peers_t *peers = malloc(sizeof *peers);
        if (!peers) {
            on_log("ava1: launcher not trusted: out of memory");
        } else if (ava1_peers_load(peers, cfg.peers_path) != 0) {
            /* The server logs the unreadable file itself and keeps pairing closed. */
            on_log("ava1: launcher not trusted: the peers file could not be read");
        } else if (!ava1_peers_contains(peers, launcher) &&
                   ava1_peers_add(peers, launcher, "launcher", (uint64_t)time(NULL), cfg.peers_path) != 0) {
            on_log("ava1: launcher not trusted: cannot write " AVA1_DIR "/peers");
        }
        free(peers);
        /* A launch token (SPEC.md §5.2) lives in memory only: the server proves it to
         * the launcher in each Welcome, so the engine needs no pairing code either. */
        if (ava1_trust_slot_token(token) == 0) {
            cfg.has_launch = 1;
            memcpy(cfg.launch_key, launcher, 32);
            memcpy(cfg.launch_token, token, 16);
            crypto_wipe(token, sizeof token);
        }
    }
    {
        /* The server keeps its own copy: do not leave the private key on this stack. */
        int rc = ava1_server_start(&cfg);
        crypto_wipe(&cfg.identity, sizeof cfg.identity);
        crypto_wipe(cfg.launch_token, sizeof cfg.launch_token);
        return rc;
    }
}
