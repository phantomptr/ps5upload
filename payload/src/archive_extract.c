/* Extract an archive on the console: the helper starts the extractor payload and follows it. See
 * include/archive_extract.h for the operation and payload/extractor/README.md for the extractor. */
#include "archive_extract.h"
#include "atomic_file.h"

#include <arpa/inet.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#ifndef EXTRACT_BOOT_TIME /* the host test says when it "started" */
#include <sys/types.h>
#include <sys/sysctl.h>
#include <sys/time.h>
#endif
#include "statvfs_avail.h"
#include <time.h>
#include <unistd.h>

#include "archive_name.h"
#include "ava1_app_gen.h"
#include "ava1_op.h"
#include "console_convert.h"
#include "fs_jobs.h"
#include "path_policy.h"
#include "proc_identity.h"
#include "proc_list.h"
#include "runtime.h"
#include "sigpipe_guard.h"
#include "webui_codec.h"
#include "monocypher.h" /* crypto_wipe */

/* The extractor ELF, embedded by payload/Makefile (xxd of payload/extractor/ps5upload-extractor.elf). */
extern unsigned char ps5upload_extractor_elf[];
extern unsigned int ps5upload_extractor_elf_len;

#define EXTRACT_REQUEST EXTRACT_DIR "/request.json"
#define EXTRACT_STATUS EXTRACT_DIR "/status.json"
#define EXTRACT_CANCEL EXTRACT_DIR "/cancel"
#define EXTRACT_RECORD EXTRACT_DIR "/job.rec"

#ifndef EXTRACT_LOADER_PORT /* the host test listens elsewhere */
#define EXTRACT_LOADER_PORT 9021
#endif
/* The name the extractor gives its process (payload/extractor/src/xmain.c). */
#define EXTRACT_PROC_NAME "ps5u-extract"
/* The extractor's XJ_PASSWORD (its own build; the two must agree): room for 255 bytes and the NUL. */
#define EXTRACT_PASSWORD_MAX 256
/* elfldr is closed for about a second while ps5upload swaps it for its patched build, and for 3 s
 * after a failed accept: a refused connect is retried this long. */
#define EXTRACT_CONNECT_RETRY_MS 8000
/* From the ELF sent to the extractor's first status. */
#define EXTRACT_START_MS 20000
#define EXTRACT_POLL_MS 200
#define EXTRACT_FIRST_POLL_MS 20u
/* After Stop: the extractor stops within one buffer; this long without it ending, it is killed. */
#define EXTRACT_KILL_AFTER_MS 10000
#define EXTRACT_KILL_WAIT_MS 10000 /* for a killed extractor to be gone before its folder is removed */
/* The extractor's XJ_TOP: a listing's names, and a request's top-level renames ("Extract here"). */
#define EXTRACT_TOP_MAX 8192
#define EXTRACT_REQUEST_MAX (16384 + 12 * EXTRACT_TOP_MAX)

static pthread_mutex_t g_busy = PTHREAD_MUTEX_INITIALIZER;
static int g_running;

int archive_extract_running(void) { return __atomic_load_n(&g_running, __ATOMIC_SEQ_CST); }

static uint64_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000u + (uint64_t)ts.tv_nsec / 1000000u;
}

static void sleep_ms(unsigned ms) { usleep(ms * 1000u); }

/* The writable roots (runtime.c), as the data layer's may_write hook applies them; usable at
 * startup too, before the data layer is configured. */
static int may_write_here(const char *p) { return is_path_allowed(p) && !path_tree_op_refused(p); }

static int read_small(const char *path, char *buf, size_t cap) {
    int fd = open(path, O_RDONLY);
    size_t at = 0;
    ssize_t n;
    if (fd < 0) return -1;
    while (at + 1 < cap && (n = read(fd, buf + at, cap - 1 - at)) > 0) at += (size_t)n;
    close(fd);
    buf[at] = 0;
    return (int)at;
}

/* `s` as a JSON string with its quotes, appended at *at. -1 when it does not fit. */
static int put_jstr(char *out, size_t cap, size_t *at, const char *s) {
    size_t need;
    if (*at + 2 >= cap) return -1;
    out[(*at)++] = '"';
    need = webui_json_escape(out + *at, cap - *at, s, strlen(s));
    if (need + 2 >= cap - *at) return -1;
    *at += need;
    out[(*at)++] = '"';
    out[*at] = 0;
    return 0;
}

static int write_request(const char *id, const char *src, const char *dest, const char *password, int merge, int replace,
                         int list, const char *top, int free_archive) {
    const size_t cap = EXTRACT_REQUEST_MAX;
    char *buf = malloc(cap);
    size_t at = 0;
    int fd, rc = -1;
    if (!buf) return -1;
    at = (size_t)snprintf(buf, cap, "{\"id\":\"%s\",\"archive\":", id);
    if (put_jstr(buf, cap, &at, src) != 0) goto out;
    at += (size_t)snprintf(buf + at, cap - at, ",\"dest\":");
    if (put_jstr(buf, cap, &at, dest) != 0) goto out;
    if (password) {
        at += (size_t)snprintf(buf + at, cap - at, ",\"password\":");
        if (put_jstr(buf, cap, &at, password) != 0) goto out;
    }
    if (top && top[0]) {
        at += (size_t)snprintf(buf + at, cap - at, ",\"top\":");
        if (put_jstr(buf, cap, &at, top) != 0) goto out;
    }
    at += (size_t)snprintf(buf + at, cap - at, ",\"merge\":%s,\"replace\":%s,\"list\":%s,\"free\":%s}\n",
                           merge ? "true" : "false", replace ? "true" : "false", list ? "true" : "false",
                           free_archive ? "true" : "false");
    if (at >= cap) goto out;
    (void)unlink(EXTRACT_REQUEST);
    fd = open(EXTRACT_REQUEST, O_WRONLY | O_CREAT | O_EXCL, 0600);
    if (fd < 0) goto out;
    rc = write(fd, buf, at) == (ssize_t)at ? 0 : -1;
    close(fd);
out:
    crypto_wipe(buf, cap); /* the password */
    free(buf);
    return rc;
}

/* Sends the extractor to the console's own ELF loader. 0, or -1 (the loader did not answer). */
static int launch_extractor(void) {
    uint64_t until = now_ms() + EXTRACT_CONNECT_RETRY_MS;
    for (;;) {
        struct sockaddr_in sa;
        struct timeval tv = {10, 0};
        int fd = socket(AF_INET, SOCK_STREAM, 0);
        if (fd < 0) return -1;
        (void)setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof tv);
        memset(&sa, 0, sizeof sa);
        sa.sin_family = AF_INET;
        sa.sin_port = htons(EXTRACT_LOADER_PORT);
        sa.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        if (connect(fd, (struct sockaddr *)&sa, sizeof sa) == 0) {
            const unsigned char *p = ps5upload_extractor_elf;
            size_t left = ps5upload_extractor_elf_len;
            while (left) {
                ssize_t w = send(fd, p, left, MSG_NOSIGNAL);
                if (w < 0 && errno == EINTR) continue;
                if (w <= 0) break;
                p += w;
                left -= (size_t)w;
            }
            if (left) {
                /* Cut short: a reset, not a FIN (EOF is the loader's "run it"), so a cut image never runs. */
                struct linger lg = {1, 0};
                (void)setsockopt(fd, SOL_SOCKET, SO_LINGER, &lg, sizeof lg);
                close(fd);
                return -1;
            }
            /* elfldr reads the ELF by its own sizes; closing promptly never leaves it waiting. */
            shutdown(fd, SHUT_WR);
            close(fd);
            return 0;
        }
        close(fd);
        if (now_ms() >= until) return -1;
        sleep_ms(250);
    }
}

typedef struct {
    char state[16];
    char message[400];
    char current[256];
    uint64_t pid, files_done, files_total, bytes_done, bytes_total;
    uint64_t files, dirs, bytes, skipped, unsafe, links, created;
    /* Freeing the archive as it is unpacked (payload/extractor/src/xfree.h). */
    char free_mode[8], left_first[256], free_why[400];
    uint64_t checking, deleting, parts, parts_freed, bytes_freed, parts_left, free_not_removed;
    uint64_t archive_bytes, unpacked, free_peak, same_drive, plan_known;
} xstatus_t;

/* The extractor's status for job `id`: 1 read, 0 none yet (or another job's). */
static int read_status(const char *id, xstatus_t *s) {
    char buf[4096], got[64];
    if (read_small(EXTRACT_STATUS, buf, sizeof buf) <= 0) return 0;
    if (!fsj_json_str(buf, "id", got, sizeof got) || strcmp(got, id) != 0) return 0;
    memset(s, 0, sizeof *s);
    if (!fsj_json_str(buf, "state", s->state, sizeof s->state)) return 0;
    (void)fsj_json_str(buf, "message", s->message, sizeof s->message);
    (void)fsj_json_str(buf, "current", s->current, sizeof s->current);
    (void)fsj_json_u64(buf, "pid", &s->pid);
    (void)fsj_json_u64(buf, "files_done", &s->files_done);
    (void)fsj_json_u64(buf, "files_total", &s->files_total);
    (void)fsj_json_u64(buf, "bytes_done", &s->bytes_done);
    (void)fsj_json_u64(buf, "bytes_total", &s->bytes_total);
    (void)fsj_json_u64(buf, "files", &s->files);
    (void)fsj_json_u64(buf, "dirs", &s->dirs);
    (void)fsj_json_u64(buf, "bytes", &s->bytes);
    (void)fsj_json_u64(buf, "skipped", &s->skipped);
    (void)fsj_json_u64(buf, "unsafe", &s->unsafe);
    (void)fsj_json_u64(buf, "links", &s->links);
    (void)fsj_json_u64(buf, "created_dest", &s->created);
    (void)fsj_json_str(buf, "free_mode", s->free_mode, sizeof s->free_mode);
    (void)fsj_json_str(buf, "left_first", s->left_first, sizeof s->left_first);
    (void)fsj_json_str(buf, "free_why", s->free_why, sizeof s->free_why);
    (void)fsj_json_u64(buf, "checking", &s->checking);
    (void)fsj_json_u64(buf, "deleting", &s->deleting);
    (void)fsj_json_u64(buf, "parts", &s->parts);
    (void)fsj_json_u64(buf, "parts_freed", &s->parts_freed);
    (void)fsj_json_u64(buf, "bytes_freed", &s->bytes_freed);
    (void)fsj_json_u64(buf, "parts_left", &s->parts_left);
    (void)fsj_json_u64(buf, "free_not_removed", &s->free_not_removed);
    (void)fsj_json_u64(buf, "archive_bytes", &s->archive_bytes);
    (void)fsj_json_u64(buf, "unpacked", &s->unpacked);
    (void)fsj_json_u64(buf, "free_peak", &s->free_peak);
    (void)fsj_json_u64(buf, "same_drive", &s->same_drive);
    (void)fsj_json_u64(buf, "plan_known", &s->plan_known);
    return 1;
}

static int pid_alive(uint64_t pid) {
    return archive_extract_pid_ok(pid) && (kill((pid_t)pid, 0) == 0 || errno == EPERM);
}

/* When the console started (kern.boottime, wall-clock seconds), or 0 when unknown. */
static unsigned long long boot_time(void) {
#ifdef EXTRACT_BOOT_TIME
    return EXTRACT_BOOT_TIME;
#else
    struct timeval bt;
    size_t len = sizeof bt;
    int mib[2] = {CTL_KERN, KERN_BOOTTIME};
    if (sysctl(mib, 2, &bt, &len, NULL, 0) != 0 || len < sizeof bt || bt.tv_sec <= 0) return 0;
    return (unsigned long long)bt.tv_sec;
#endif
}

/* 1 when `file` (status.json or job.rec) was last written before the console started: a power cut
 * ended the extraction it tells of, and its pids may be other processes' now. */
static int from_earlier_boot(const char *file) {
    struct stat st;
    return stat(file, &st) == 0 && cc_from_earlier_boot((unsigned long long)st.st_mtime, boot_time());
}

/* 1 when `pid`, read from such a file, still runs a job of ours. As console_convert.c's
 * pid_still_ours: a live process with one of our names always does; the boot test only discounts a
 * live pid that cannot be shown to be ours. */
static int pid_still_ours(uint64_t pid, int helper_too, int earlier_boot) {
    char name[64];
    if (!pid_alive(pid)) return 0;
    if (!earlier_boot) return 1;
    if (proc_name_by_pid((int)pid, name, sizeof name) != 0) return 0;
    return strcmp(name, EXTRACT_PROC_NAME) == 0 || (helper_too && proc_name_is_ours(name));
}

/* The extractor's temporary files (".ps5u-x-<pid>-*.part") left in `dir` when it was killed. */
static void sweep_parts(const char *dir, uint64_t pid, int depth) {
    char prefix[48], path[1400];
    DIR *d;
    struct dirent *e;
    struct stat st;
    if (depth > 64 || !(d = opendir(dir))) return;
    snprintf(prefix, sizeof prefix, ".ps5u-x-%llu-", (unsigned long long)pid);
    while ((e = readdir(d)) != NULL) {
        if (strcmp(e->d_name, ".") == 0 || strcmp(e->d_name, "..") == 0) continue;
        if ((size_t)snprintf(path, sizeof path, "%s/%s", dir, e->d_name) >= sizeof path) continue;
        if (lstat(path, &st) != 0) continue;
        if (S_ISDIR(st.st_mode)) sweep_parts(path, pid, depth + 1);
        else if (S_ISREG(st.st_mode) && strncmp(e->d_name, prefix, strlen(prefix)) == 0) (void)unlink(path);
    }
    closedir(d);
}

/* "<extractor pid> <helper pid> <made the folder> <parts of the archive deleted>\n<folder>\n". A helper
 * older than the last field reads it as part of the folder's line and leaves the folder alone. */
static void write_record(uint64_t xpid, int created, int freed, const char *dest) {
    FILE *f = state_file_fopen(EXTRACT_RECORD, "w", STATE_FILE_MODE);
    if (!f) return;
    fprintf(f, "%llu %ld %d %d\n%s\n", (unsigned long long)xpid, (long)getpid(), created, freed, dest);
    /* On the disk before the files it speaks of: after a power cut it is what the next start goes by. */
    (void)atomic_file_close_stream(f);
}

void archive_extract_sweep_request(void) {
    struct stat st;
    if (stat(EXTRACT_REQUEST, &st) != 0 || !archive_extract_request_stale(st.st_mtime, time(NULL))) return;
    fprintf(stderr, "extract: removing a request no extractor read\n");
    (void)unlink(EXTRACT_REQUEST);
}

void archive_extract_sweep(void) {
    char buf[1400], dest[1100];
    unsigned long long xpid = 0;
    long hpid = 0;
    int created = 0, freed = 0;
    archive_extract_sweep_request();
    if (read_small(EXTRACT_RECORD, buf, sizeof buf) <= 0) return;
    dest[0] = 0;
    if (sscanf(buf, "%llu %ld %d %d\n%1023[^\n]", &xpid, &hpid, &created, &freed, dest) < 4 &&
        (freed = 0, sscanf(buf, "%llu %ld %d\n%1023[^\n]", &xpid, &hpid, &created, dest) < 3)) {
        (void)unlink(EXTRACT_RECORD);
        return;
    }
    /* The helper that wrote it, or its extractor, still runs (a takeover lets the old one finish). */
    {
        int earlier = from_earlier_boot(EXTRACT_RECORD);
        if ((hpid > 1 && hpid != (long)getpid() && pid_still_ours((uint64_t)hpid, 1, earlier)) ||
            pid_still_ours(xpid, 0, earlier))
            return;
    }
    if (dest[0] == '/' && may_write_here(dest)) {
        char sbuf[4096], state[16] = "";
        uint64_t spid = 0;
        if (read_small(EXTRACT_STATUS, sbuf, sizeof sbuf) > 0) {
            (void)fsj_json_u64(sbuf, "pid", &spid);
            (void)fsj_json_str(sbuf, "state", state, sizeof state);
        }
        uint64_t sfreed = 0, sdeleting = 0;
        if (read_small(EXTRACT_STATUS, sbuf, sizeof sbuf) > 0) {
            (void)fsj_json_u64(sbuf, "parts_freed", &sfreed);
            (void)fsj_json_u64(sbuf, "deleting", &sdeleting);
        }
        if (freed || sfreed || sdeleting) {
            /* Part of the archive is gone: the files written are the only copy of what it held. */
            fprintf(stderr, "extract: a helper died mid-extraction after parts of the archive were deleted; keeping %s\n",
                    dest);
            if (xpid) sweep_parts(dest, xpid, 0);
        } else if (archive_extract_sweep_keeps(xpid, spid, state)) {
            /* The extractor finished after its helper died: the folder is whole (and no part
             * file is left). Only the record and the status go. */
            fprintf(stderr, "extract: a helper died mid-extraction, its extractor finished; keeping %s\n", dest);
            (void)unlink(EXTRACT_STATUS);
        } else if (created && !fsj_path_is_root(dest)) {
            fprintf(stderr, "extract: a helper died mid-extraction; removing the folder it made: %s\n", dest);
            (void)fsj_rm_rf(dest, 0, NULL);
        } else if (xpid) {
            sweep_parts(dest, xpid, 0);
        }
    }
    (void)unlink(EXTRACT_RECORD);
}

/* <dir>/<archive_folder_name(base)> for `src`. 0 or -1. */
static int default_dest(const char *src, char *name, size_t name_cap, char *dest, size_t dest_cap) {
    const char *slash = strrchr(src, '/');
    if (!slash || archive_folder_name(slash + 1, name, name_cap) != 0) return -1;
    if ((size_t)snprintf(dest, dest_cap, "%.*s/%s", (int)(slash - src), src, name) >= dest_cap) return -1;
    return 0;
}

const char *archive_extract_probe(const char *path, archive_probe_t *p) {
    char src[1024], vol[1100];
    struct stat st;
    struct statvfs sv;
    const char *slash;
    memset(p, 0, sizeof *p);
    if (snprintf(src, sizeof src, "%s", path) >= (int)sizeof src) return "fs_extract_path_not_allowed";
    if (fsj_normalize_path(src) != 0 || !may_write_here(src)) return "fs_extract_path_not_allowed";
    slash = strrchr(src, '/');
    p->kind = archive_kind(slash + 1);
    if (!p->kind) return "fs_extract_not_archive";
    if (stat(src, &st) != 0 || !S_ISREG(st.st_mode)) return "fs_extract_open_failed";
    if (default_dest(src, p->name, sizeof p->name, p->dest, sizeof p->dest) != 0) return "fs_extract_bad_dest";
    for (unsigned k = 0; k < 1000; k++) {
        if (archive_volume_name(src, k, vol, sizeof vol) != 0 || stat(vol, &st) != 0 || !S_ISREG(st.st_mode)) break;
        p->size += (uint64_t)st.st_size;
        p->volumes++;
    }
    p->exists = lstat(p->dest, &st) == 0;
    {
        char dir[1024];
        snprintf(dir, sizeof dir, "%.*s", (int)(slash - src), src);
        if (statvfs(dir[0] ? dir : "/", &sv) == 0) {
            p->free = statvfs_avail_bytes(&sv);
            p->have_free = 1;
        }
    }
    return NULL;
}

/* Follows the started extractor until it ends. 1 done, 0 failed (s says why), -1 it never started
 * or died (message set). */
static int follow(ava1_op_ctx_t *c, const char *id, xstatus_t *s, const char *dest) {
    uint64_t started = now_ms(), cancel_at = 0, files_seen = 0, bytes_seen = 0, tot_files = 0, tot_bytes = 0;
    uint64_t rec_pid = 0;
    int have = 0, cancel_sent = 0, rec_created = -1, rec_freed = -1;
    for (;;) {
        xstatus_t cur;
        if (read_status(id, &cur)) {
            have = 1;
            /* What a helper that dies now leaves behind, for the next start's sweep. */
            if (cur.pid != rec_pid || (int)cur.created != rec_created ||
                (int)(cur.parts_freed > 0 || cur.deleting) != rec_freed) {
                rec_pid = cur.pid;
                rec_created = (int)cur.created;
                rec_freed = cur.parts_freed > 0 || cur.deleting;
                write_record(rec_pid, rec_created, rec_freed, dest);
            }
            *s = cur;
            if (cur.files_total != tot_files || cur.bytes_total != tot_bytes) {
                tot_files = cur.files_total;
                tot_bytes = cur.bytes_total;
                ava1_op_set_total(c, tot_files, tot_bytes);
            }
            if (cur.files_done > files_seen || cur.bytes_done > bytes_seen) {
                ava1_op_add(c, cur.files_done > files_seen ? cur.files_done - files_seen : 0,
                            cur.bytes_done > bytes_seen ? cur.bytes_done - bytes_seen : 0);
                if (cur.files_done > files_seen) files_seen = cur.files_done;
                if (cur.bytes_done > bytes_seen) bytes_seen = cur.bytes_done;
            }
            if (strcmp(cur.state, "running") != 0) return strcmp(cur.state, "done") == 0 ? 1 : 0;
            if (cur.checking) ava1_op_message(c, "checking the archive before deleting any of it");
            else if (cur.current[0]) ava1_op_message(c, "extracting %s", cur.current);
        }
        if (!cancel_sent && ava1_op_cancelled(c)) {
            int fd = open(EXTRACT_CANCEL, O_WRONLY | O_CREAT, 0600);
            if (fd >= 0) close(fd);
            cancel_sent = 1;
            cancel_at = now_ms();
        }
        if (!have) {
            if (now_ms() - started > EXTRACT_START_MS) {
                ava1_op_message(c, "fs_extract_not_started");
                return -1;
            }
        } else if (!pid_alive(s->pid)) {
            /* It may have ended between the read and this check: one more read. */
            xstatus_t last;
            if (read_status(id, &last) && strcmp(last.state, "running") != 0) {
                *s = last;
                return strcmp(last.state, "done") == 0 ? 1 : 0;
            }
            ava1_op_message(c, "fs_extract_died");
            sweep_parts(dest, s->pid, 0);
            return -1;
        } else if (cancel_sent && now_ms() - cancel_at > EXTRACT_KILL_AFTER_MS) {
            fprintf(stderr, "extract: the extractor (pid %llu) did not stop; killing it\n", (unsigned long long)s->pid);
            /* pid_alive passed just above, so it is a real pid; never this helper's own. */
            if (archive_extract_pid_ok(s->pid) && (pid_t)s->pid != getpid()) (void)kill((pid_t)s->pid, SIGKILL);
            /* Until it is really gone, not a fixed half second: a process inside a long write (a
             * slow USB drive) ends only when that write returns, and the caller removes the folder
             * next, under a writer that was still putting files into it. Bounded, so a pid that
             * never goes away cannot hold the job (and the one-at-a-time lock) for good. */
            for (int i = 0; i < EXTRACT_KILL_WAIT_MS / 100 && pid_alive(s->pid); i++) sleep_ms(100);
            sleep_ms(500);
            sweep_parts(dest, s->pid, 0);
            ava1_op_message(c, "fs_extract_cancelled");
            return -1;
        }
        /* Quick until the extractor has spoken: a helper that dies before the record is written leaves a
         * half-made folder nobody can tell from one that was there before. */
        sleep_ms(have ? EXTRACT_POLL_MS : EXTRACT_FIRST_POLL_MS);
    }
}

/* A listing's plan for freeing the archive as it is unpacked, as the member ,"free":{...}: "mode"
 * ("parts", "end", or "" when it can't be done and "why" says so), "parts", "archive_bytes",
 * "unpacked" (0: not known), "peak" (the most room the unpack takes at once on the archive's own
 * drive, beyond what is free), "same_drive", "known" (unpacked and peak are from the listing). */
static int put_free_plan(char *out, size_t cap, size_t *at, const xstatus_t *s) {
    *at += (size_t)snprintf(out + *at, cap - *at, ",\"free\":{\"mode\":");
    if (*at >= cap || put_jstr(out, cap, at, s->free_mode) != 0) return -1;
    *at += (size_t)snprintf(out + *at, cap - *at,
                            ",\"parts\":%llu,\"archive_bytes\":%llu,\"unpacked\":%llu,\"peak\":%llu,\"same_drive\":%s,"
                            "\"known\":%s,\"why\":",
                            (unsigned long long)s->parts, (unsigned long long)s->archive_bytes,
                            (unsigned long long)s->unpacked, (unsigned long long)s->free_peak,
                            s->same_drive ? "true" : "false", s->plan_known ? "true" : "false");
    if (*at >= cap || put_jstr(out, cap, at, s->free_why) != 0) return -1;
    if (*at + 2 >= cap) return -1;
    out[(*at)++] = '}';
    out[*at] = 0;
    return 0;
}

int archive_extract_op(void *arg, ava1_op_ctx_t *c, const uint8_t *args, size_t n) {
    char src[1024], dest[1024], name[256], id[40], *password = NULL, *top = NULL;
    const char *json = (const char *)args;
    const char *slash;
    uint64_t merge = 0, replace = 0, list = 0, free_archive = 0;
    struct stat st;
    xstatus_t s;
    int dest_existed, status = AVA1_ERR_IO, r;
    (void)arg;
    (void)n;
    memset(&s, 0, sizeof s);
    if (!fsj_json_str(json, "path", src, sizeof src) || !src[0]) {
        ava1_op_message(c, "fs_extract_missing_path");
        return AVA1_ERR_PROTOCOL;
    }
    if (fsj_normalize_path(src) != 0 || !may_write_here(src) || strncmp(src, "/mnt/shadowmnt/", 15) == 0) {
        ava1_op_message(c, "fs_extract_path_not_allowed");
        return AVA1_ERR_PATH;
    }
    slash = strrchr(src, '/');
    if (!archive_kind(slash + 1)) {
        ava1_op_message(c, "fs_extract_not_archive");
        return AVA1_ERR_PATH;
    }
    if (stat(src, &st) != 0 || !S_ISREG(st.st_mode)) {
        ava1_op_message(c, "fs_extract_open_failed");
        return AVA1_ERR_PATH;
    }
    if (!fsj_json_str(json, "dest", dest, sizeof dest) || !dest[0]) {
        if (default_dest(src, name, sizeof name, dest, sizeof dest) != 0) {
            ava1_op_message(c, "fs_extract_bad_dest");
            return AVA1_ERR_PATH;
        }
    }
    {
        /* The destination: allowed, not a drive's root, inside a folder that exists. */
        char parent[1024];
        const char *ps;
        if (fsj_normalize_path(dest) != 0 || !archive_extract_dest_ok(dest) || !may_write_here(dest) ||
            fsj_path_is_root(dest) || strncmp(dest, "/mnt/shadowmnt/", 15) == 0) {
            ava1_op_message(c, "fs_extract_path_not_allowed");
            return AVA1_ERR_PATH;
        }
        ps = strrchr(dest, '/');
        snprintf(parent, sizeof parent, "%.*s", (int)(ps - dest), dest);
        if (!parent[0] || stat(parent, &st) != 0 || !S_ISDIR(st.st_mode)) {
            ava1_op_message(c, "fs_extract_bad_dest");
            return AVA1_ERR_PATH;
        }
    }
    (void)fsj_json_u64(json, "merge", &merge);
    (void)fsj_json_u64(json, "replace", &replace);
    /* list: only the archive's top-level names, nothing written ("Extract here" compares them with
     * the folder before it starts). A helper older than this ignores it and refuses the folder that
     * is already there (the apps send merge false), so a listing never extracts anything. */
    (void)fsj_json_u64(json, "list", &list);
    /* free: delete the archive as it is unpacked (payload/extractor/src/xfree.h); with list, only
     * the plan. An older extractor ignores it and deletes nothing. */
    (void)fsj_json_u64(json, "free", &free_archive);
    dest_existed = lstat(dest, &st) == 0;
    if (dest_existed && !merge && !list) {
        ava1_op_message(c, "fs_extract_destination_exists");
        return AVA1_ERR_PATH;
    }
    if (dest_existed && !S_ISDIR(st.st_mode)) {
        ava1_op_message(c, "fs_extract_bad_dest");
        return AVA1_ERR_PATH;
    }
    if (pthread_mutex_trylock(&g_busy) != 0) {
        ava1_op_message(c, "fs_extract_busy");
        return AVA1_ERR_BUSY;
    }
    /* Not beside a conversion being written: both write a drive hard and hold memory. Our flag
     * first, then the converter's (both seq_cst; console_convert.c does the same the other way
     * round): of two that start at once at least one sees the other and backs out. */
    __atomic_store_n(&g_running, 1, __ATOMIC_SEQ_CST);
    if (console_convert_building()) {
        __atomic_store_n(&g_running, 0, __ATOMIC_SEQ_CST);
        pthread_mutex_unlock(&g_busy);
        /* the conversion is what holds the drive, not another extraction */
        ava1_op_message(c, "convert_busy");
        return AVA1_ERR_BUSY;
    }
    password = malloc(1024);
    if (!password) {
        ava1_op_message(c, "fs_extract_no_memory");
        status = AVA1_ERR_IO;
        goto unlock;
    }
    if (!fsj_json_str(json, "password", password, 1024)) {
        free(password);
        password = NULL;
    }
    /* Renames of top-level entries ("from/to/..."), passed to the extractor as they are. */
    top = malloc(EXTRACT_TOP_MAX);
    if (!top) {
        ava1_op_message(c, "fs_extract_no_memory");
        status = AVA1_ERR_IO;
        goto unlock;
    }
    /* fsj_json_str refuses a value that does not fit (or is malformed) and leaves `top` empty:
     * the request is refused rather than run without its renames (an entry the user chose to leave
     * out would be written over what is there). */
    top[0] = 0;
    if (!list && fsj_json_present(json, "top") && !fsj_json_str(json, "top", top, EXTRACT_TOP_MAX)) {
        top[0] = 0;
        ava1_op_message(c, "fs_extract_bad_dest: too many names");
        status = AVA1_ERR_PROTOCOL;
        goto unlock;
    }
    /* The extractor keeps a password in EXTRACT_PASSWORD_MAX bytes (XJ_PASSWORD,
     * payload/extractor/src/xjob.h) and cannot take a longer one: this accepted up to 1023, wrote
     * it to the request, and the extractor was started only to refuse the request it could not
     * read. A password that long is not one it can open anything with, so say so before anything
     * is written to disk or loaded. */
    if (password && strlen(password) >= EXTRACT_PASSWORD_MAX) {
        ava1_op_message(c, "fs_extract_wrong_password");
        status = AVA1_ERR_IO;
        goto unlock;
    }
    (void)mkdir(EXTRACT_DIR, 0700);
    archive_extract_sweep();
    {
        /* A previous extractor still running (its helper was replaced): one at a time. */
        char buf[4096];
        uint64_t old = 0;
        char state[16];
        if (read_small(EXTRACT_STATUS, buf, sizeof buf) > 0 && fsj_json_str(buf, "state", state, sizeof state) &&
            strcmp(state, "running") == 0 && fsj_json_u64(buf, "pid", &old) &&
            pid_still_ours(old, 0, from_earlier_boot(EXTRACT_STATUS))) {
            ava1_op_message(c, "fs_extract_busy");
            status = AVA1_ERR_BUSY;
            goto unlock;
        }
    }
    (void)unlink(EXTRACT_STATUS);
    (void)unlink(EXTRACT_CANCEL);
    {
        uint8_t rnd[8];
        arc4random_buf(rnd, sizeof rnd);
        snprintf(id, sizeof id, "%02x%02x%02x%02x%02x%02x%02x%02x", rnd[0], rnd[1], rnd[2], rnd[3], rnd[4], rnd[5],
                 rnd[6], rnd[7]);
    }
    if (write_request(id, src, dest, password, (int)merge, (int)replace, (int)list, top, (int)free_archive) != 0) {
        ava1_op_message(c, "fs_extract_write_failed: request");
        goto unlock;
    }
    ava1_op_message(c, "starting the extractor");
    if (launch_extractor() != 0) {
        (void)unlink(EXTRACT_REQUEST);
        ava1_op_message(c, "fs_extract_loader_unreachable");
        status = AVA1_ERR_IO;
        goto unlock;
    }
    r = follow(c, id, &s, dest);
    (void)unlink(EXTRACT_REQUEST); /* never started: the password is not left on disk */
    if (r == 1 && list) {
        /* The names, from the extractor's last status (heap: up to EXTRACT_TOP_MAX of them). */
        char *st_buf = malloc(EXTRACT_REQUEST_MAX), *names = malloc(EXTRACT_TOP_MAX), *dirs = malloc(EXTRACT_TOP_MAX),
             *resp = malloc(EXTRACT_REQUEST_MAX);
        if (st_buf && names && dirs && resp && read_small(EXTRACT_STATUS, st_buf, EXTRACT_REQUEST_MAX) > 0) {
            size_t at = 0;
            char more[8] = "";
            (void)fsj_json_str(st_buf, "top", names, EXTRACT_TOP_MAX);
            (void)fsj_json_str(st_buf, "top_dirs", dirs, EXTRACT_TOP_MAX);
            {
                /* top_more is a bare true/false */
                const char *m = strstr(st_buf, "\"top_more\":");
                if (m) snprintf(more, sizeof more, "%s", strncmp(m + 11, "true", 4) == 0 ? "true" : "false");
            }
            int ok;
            at = (size_t)snprintf(resp, EXTRACT_REQUEST_MAX, "{\"path\":");
            ok = put_jstr(resp, EXTRACT_REQUEST_MAX, &at, dest) == 0;
            if (ok) {
                at += (size_t)snprintf(resp + at, EXTRACT_REQUEST_MAX - at, ",\"top\":");
                ok = put_jstr(resp, EXTRACT_REQUEST_MAX, &at, names) == 0;
            }
            if (ok) {
                at += (size_t)snprintf(resp + at, EXTRACT_REQUEST_MAX - at, ",\"top_dirs\":");
                ok = put_jstr(resp, EXTRACT_REQUEST_MAX, &at, dirs) == 0;
            }
            if (ok) {
                at += (size_t)snprintf(resp + at, EXTRACT_REQUEST_MAX - at, ",\"top_more\":%s,\"listed\":true",
                                       more[0] ? more : "false");
                if (free_archive && at < EXTRACT_REQUEST_MAX) ok = put_free_plan(resp, EXTRACT_REQUEST_MAX, &at, &s) == 0;
            }
            if (ok && at + 2 < EXTRACT_REQUEST_MAX) {
                resp[at++] = '}';
                resp[at] = 0;
                (void)ava1_op_set_result(c, resp, at);
            }
        }
        free(st_buf);
        free(names);
        free(dirs);
        free(resp);
        ava1_op_message(c, "%s", "");
        status = AVA1_STATUS_OK;
    } else if (r == 1) {
        char resp[1600];
        size_t at = 0;
        at = (size_t)snprintf(resp, sizeof resp, "{\"path\":");
        if (put_jstr(resp, sizeof resp, &at, dest) == 0) {
            at += (size_t)snprintf(resp + at, sizeof resp - at,
                                   ",\"files\":%llu,\"dirs\":%llu,\"bytes\":%llu,\"skipped\":%llu,\"unsafe\":%llu,\"links\":%llu",
                                   (unsigned long long)s.files, (unsigned long long)s.dirs, (unsigned long long)s.bytes,
                                   (unsigned long long)s.skipped, (unsigned long long)s.unsafe, (unsigned long long)s.links);
            if (free_archive && at < sizeof resp)
                at += (size_t)snprintf(resp + at, sizeof resp - at,
                                       ",\"parts_freed\":%llu,\"bytes_freed\":%llu,\"free_not_removed\":%llu",
                                       (unsigned long long)s.parts_freed, (unsigned long long)s.bytes_freed,
                                       (unsigned long long)s.free_not_removed);
            if (at + 2 < sizeof resp) {
                resp[at++] = '}';
                resp[at] = 0;
                (void)ava1_op_set_result(c, resp, at);
            }
        }
        ava1_op_message(c, "%s", "");
        status = AVA1_STATUS_OK;
    } else if (s.parts_freed || s.deleting) {
        /* Part of the archive is gone, so what was written is the only copy of what it held: the
         * folder stays, whatever stopped it, and the message says so first (the cause after it). */
        char cause[400];
        snprintf(cause, sizeof cause, "%s", r == 0 && s.message[0] ? s.message : (ava1_op_cancelled(c) ? "fs_extract_cancelled" : "fs_extract_died"));
        fprintf(stderr, "extract: %s stopped (%s) after %llu part(s) of it were deleted; keeping %s\n", src, cause,
                (unsigned long long)s.parts_freed, dest);
        ava1_op_message(c, "fs_extract_partly_freed: %llu %llu %s | %s | %s", (unsigned long long)s.parts_freed,
                        (unsigned long long)s.parts_left, s.left_first[0] ? s.left_first : "-", dest, cause);
        status = AVA1_ERR_IO;
    } else {
        if (r == 0) ava1_op_message(c, "%s", s.message[0] ? s.message : "fs_extract_corrupt");
        status = (r == 0 && strncmp(s.message, "fs_extract_cancelled", 20) == 0) || ava1_op_cancelled(c) ? AVA1_ERR_CANCELLED
                                                                                                         : AVA1_ERR_IO;
        if (status == AVA1_ERR_CANCELLED) ava1_op_message(c, "fs_extract_cancelled");
        /* Nothing kept from a run that made the folder; a merge keeps what it wrote. Only the extractor
         * knows that it made it: the folder can be someone else's, put there since dest_existed was read.
         * A killed one may have said so after the last read. */
        {
            xstatus_t last;
            if (read_status(id, &last)) s.created = last.created;
        }
        if (!dest_existed && s.created && lstat(dest, &st) == 0 && S_ISDIR(st.st_mode)) {
            fprintf(stderr, "extract: %s failed (%s); removing %s\n", src, s.message[0] ? s.message : "-", dest);
            (void)fsj_rm_rf(dest, 0, NULL);
        }
    }
    (void)unlink(EXTRACT_RECORD);
    (void)unlink(EXTRACT_STATUS);
    (void)unlink(EXTRACT_CANCEL);
unlock:
    if (password) {
        crypto_wipe(password, 1024);
        free(password);
    }
    free(top);
    __atomic_store_n(&g_running, 0, __ATOMIC_SEQ_CST);
    pthread_mutex_unlock(&g_busy);
    return status;
}

void archive_extract_register(void) { (void)ava1_op_register(AVA1_JOB_OP_ARCHIVE_EXTRACT, archive_extract_op, NULL); }
