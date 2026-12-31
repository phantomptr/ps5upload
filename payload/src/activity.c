#include "activity.h"
#include "atomic_file.h"

#include "content_db.h"

#include <ctype.h>
#include <dirent.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/types.h>
#include <sys/user.h>
#include <time.h>
#include <unistd.h>

#include <ps5/kernel.h>

#define MAX_TITLES 512
#define TITLE_ID_LEN 16
/* Overridable so the host selftest can point them at a temp directory;
 * the payload always builds with the real console paths. */
#ifndef ACTIVITY_FILE
#define ACTIVITY_FILE "/data/ps5upload/activity.json"
#endif
#ifndef ACTIVITY_DIR
#define ACTIVITY_DIR "/data/ps5upload"
#endif
#define POLL_INTERVAL_SEC 30
#define LAUNCH_DEBOUNCE_SEC 5
#define TOTAL_SECONDS_SANE_MAX (1ull << 40) /* some 35,000 years */

/* sysctl KERN_PROC kinfo layout offsets (same as cheats.c) */
#define KINFO_STRUCT_MINSIZE 448
#define KINFO_PID_OFFSET     72

/* Canonical layout + title-id helpers. The previous local copy put
 * title_id at offset 64, so play-time tracking never saw a game. */
#include "app_info.h"

#include "play_pick.h"
#include "power_phase.h"
#include "proc_identity.h"
typedef struct {
    char     title_id[TITLE_ID_LEN];
    uint64_t launches;
    uint64_t total_seconds;
    int64_t  last_launch_ts;
    int64_t  last_seen_ts;
    int64_t  session_started_ts;
} entry_t;

static entry_t g_entries[MAX_TITLES];
static int g_count;
static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static atomic_int g_watcher_running;
static time_t g_last_save;
/* What the file does not hold yet: a launch, an end or a new entry (g_dirty), or only a running
 * game's last-seen time (g_play_dirty). With neither, a save would rewrite and sync the same bytes
 * on the console's internal drive, 1,000 times a day from an idle helper. Under g_lock. */
static int g_dirty;
static int g_play_dirty;

static int64_t now_ts(void) {
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (int64_t)ts.tv_sec;
}

static entry_t *find_entry(const char *title_id) {
    for (int i = 0; i < g_count; i++) {
        if (strcasecmp(g_entries[i].title_id, title_id) == 0)
            return &g_entries[i];
    }
    return NULL;
}

static entry_t *find_or_create(const char *title_id) {
    entry_t *e = find_entry(title_id);
    if (e) return e;
    if (g_count >= MAX_TITLES) return NULL;
    e = &g_entries[g_count++];
    memset(e, 0, sizeof(*e));
    strncpy(e->title_id, title_id, TITLE_ID_LEN - 1);
    return e;
}

static void json_escape(const char *in, char *out, size_t cap) {
    size_t o = 0;
    for (const char *s = in; *s && o + 2 < cap; s++) {
        if (*s == '"' || *s == '\\') { out[o++] = '\\'; out[o++] = *s; }
        else if (*s == '\n') { out[o++] = '\\'; out[o++] = 'n'; }
        else if ((unsigned char)*s >= 0x20) out[o++] = *s;
    }
    out[o] = '\0';
}

static void load_state(void) {
    FILE *f = fopen(ACTIVITY_FILE, "r");
    if (!f) return;
    /* 64 KiB on the heap: the AVA1 management workers also hold Sony calls on their stack. */
    const size_t buf_cap = 65536;
    char *buf = malloc(buf_cap);
    if (!buf) {
        fclose(f);
        return;
    }
    size_t n = fread(buf, 1, buf_cap - 1, f);
    fclose(f);
    buf[n] = '\0';

    const char *p = buf;
    while (p && *p) {
        const char *tid_start = strchr(p, '"');
        if (!tid_start) break;
        tid_start++;
        const char *tid_end = strchr(tid_start, '"');
        if (!tid_end) break;

        char tid[TITLE_ID_LEN] = "";
        size_t tlen = (size_t)(tid_end - tid_start);
        if (tlen >= TITLE_ID_LEN) tlen = TITLE_ID_LEN - 1;
        memcpy(tid, tid_start, tlen);
        tid[tlen] = '\0';

        if (strlen(tid) < 4) { p = tid_end + 1; continue; }

        entry_t *e = find_or_create(tid);
        if (!e) { p = tid_end + 1; continue; }

        const char *obj_end = strchr(tid_end, '}');
        if (!obj_end) break;

        const char *q;
        if ((q = strstr(tid_end, "\"launches\":"))) {
            e->launches = strtoull(q + 11, NULL, 10);
        }
        if ((q = strstr(tid_end, "\"totalSeconds\":"))) {
            e->total_seconds = strtoull(q + 15, NULL, 10);
            /* An older helper could save a total that underflowed: its real value is gone. */
            if (e->total_seconds > TOTAL_SECONDS_SANE_MAX) e->total_seconds = 0;
        }
        if ((q = strstr(tid_end, "\"lastLaunchTs\":"))) {
            e->last_launch_ts = (int64_t)strtoll(q + 15, NULL, 10);
        }
        if ((q = strstr(tid_end, "\"lastSeenTs\":"))) {
            e->last_seen_ts = (int64_t)strtoll(q + 13, NULL, 10);
        }
        if ((q = strstr(tid_end, "\"sessionStartedTs\":"))) {
            e->session_started_ts = (int64_t)strtoll(q + 19, NULL, 10);
        }

        p = obj_end + 1;
    }
    free(buf);

    if (g_count > 0) {
        pthread_mutex_lock(&g_lock);
        for (int i = 0; i < g_count; i++) {
            if (g_entries[i].session_started_ts > 0 &&
                g_entries[i].last_seen_ts > g_entries[i].session_started_ts) {
                g_entries[i].total_seconds +=
                    (uint64_t)(g_entries[i].last_seen_ts -
                               g_entries[i].session_started_ts);
                g_entries[i].session_started_ts = 0;
                g_dirty = 1;
            }
        }
        pthread_mutex_unlock(&g_lock);
    }
}

/* Whether the watcher should save now: a change a restart must find within a minute, a running
 * game's time every few minutes (a crash loses at most that much play), and nothing else. The
 * shutdown flush saves whatever is left. A clock moved back counts as due. Nothing is due while the
 * console goes to rest or wakes (power_phase_quiet, #1454): it is saved on the first settled poll. */
#define ACTIVITY_SAVE_CHANGE_SEC 60
#define ACTIVITY_SAVE_PLAY_SEC 180
static int activity_save_due(int dirty, int play_dirty, int64_t since_save, int quiet) {
    if (quiet) return 0;
    if (since_save < 0) return dirty || play_dirty;
    return (dirty && since_save > ACTIVITY_SAVE_CHANGE_SEC) ||
           (play_dirty && since_save > ACTIVITY_SAVE_PLAY_SEC);
}

static void save_state(void) {
    char tmp[256];
    snprintf(tmp, sizeof(tmp), "%s.tmp", ACTIVITY_FILE);
    FILE *f = state_file_fopen(tmp, "w", STATE_FILE_MODE);
    if (!f) return;

    fprintf(f, "{");
    int first = 1;
    for (int i = 0; i < g_count; i++) {
        entry_t *e = &g_entries[i];
        if (e->launches == 0 && e->total_seconds == 0 &&
            e->session_started_ts == 0) {
            continue;
        }
        char esc_tid[32];
        json_escape(e->title_id, esc_tid, sizeof(esc_tid));
        if (!first) fprintf(f, ",");
        fprintf(f, "\"%s\":{\"launches\":%llu,\"totalSeconds\":%llu,"
                   "\"lastLaunchTs\":%lld,\"lastSeenTs\":%lld,"
                   "\"sessionStartedTs\":%lld}",
                esc_tid,
                (unsigned long long)e->launches,
                (unsigned long long)e->total_seconds,
                (long long)e->last_launch_ts,
                (long long)e->last_seen_ts,
                (long long)e->session_started_ts);
        first = 0;
    }
    fprintf(f, "}");

    /* Atomic replace, done properly.
     *
     * fprintf() buffers, so a full disk or an I/O error does not
     * surface until the stream is flushed. Renaming without checking
     * would publish a truncated file over the good one and lose every
     * play-time total we had -- and a console low on space is exactly
     * when this fires. ferror() catches the buffered write failures,
     * fsync() gets the bytes down before the rename makes them
     * visible, and any failure leaves the previous file untouched.
     *
     * notif.c, cheats.c and the ownership writer in runtime.c all do
     * this; this function was the one that did not. */
    int failed = ferror(f) != 0;
    if (!failed) {
        int fd = fileno(f);
        if (fd >= 0) (void)fsync(fd);
    }
    if (fclose(f) != 0) failed = 1;
    if (failed) {
        (void)unlink(tmp);
        return;
    }
    (void)rename(tmp, ACTIVITY_FILE);
}

/* Adopt a game that was already running when we started watching.
 *
 * Counting it as a launch would be a guess, and a wrong one: reloading
 * the helper mid-session made "times played" climb every time, so the
 * number drifted upward with no relation to how often the game was
 * actually started. We only count launches we witnessed.
 *
 * The session clock starts now rather than at the real launch, because
 * we genuinely do not know when that was -- better to under-count the
 * current session than to invent time the user may not have played. */
static void record_resume(const char *title_id) {
    pthread_mutex_lock(&g_lock);
    entry_t *e = find_or_create(title_id);
    if (!e) { pthread_mutex_unlock(&g_lock); return; }
    int64_t now = now_ts();
    /* A session left open by an unclean shutdown is closed out first,
     * so its time is banked rather than double-counted from `now`. */
    if (e->session_started_ts > 0 && e->last_seen_ts > e->session_started_ts) {
        e->total_seconds += (uint64_t)(e->last_seen_ts - e->session_started_ts);
    }
    e->session_started_ts = now;
    e->last_seen_ts = now;
    g_dirty = 1;
    pthread_mutex_unlock(&g_lock);
}

static void record_launch(const char *title_id) {
    pthread_mutex_lock(&g_lock);
    entry_t *e = find_or_create(title_id);
    if (!e) { pthread_mutex_unlock(&g_lock); return; }

    int64_t now = now_ts();
    if (e->session_started_ts > 0) {
        /* A bounce only when the clock ran forward: moved back, every launch would read as one. */
        if (now >= e->last_launch_ts && now - e->last_launch_ts < LAUNCH_DEBOUNCE_SEC) {
            e->last_seen_ts = now;
            pthread_mutex_unlock(&g_lock);
            return;
        }
        /* These are wall-clock: this app sets the console's clock and Sony's NTP can step it back,
         * and a negative span cast to unsigned would be saved as 18 quintillion seconds. */
        if (e->last_seen_ts > e->session_started_ts)
            e->total_seconds += (uint64_t)(e->last_seen_ts - e->session_started_ts);
        e->session_started_ts = 0;
    }

    e->launches++;
    e->session_started_ts = now;
    e->last_launch_ts = now;
    e->last_seen_ts = now;
    g_dirty = 1;
    pthread_mutex_unlock(&g_lock);
}

static void record_exit(const char *title_id) {
    pthread_mutex_lock(&g_lock);
    entry_t *e = find_entry(title_id);
    if (!e || e->session_started_ts == 0) {
        pthread_mutex_unlock(&g_lock);
        return;
    }
    /* Ended at most one poll after it was last seen being played: a game
     * closed in rest mode or after a stall did not play through the gap. */
    int64_t end = now_ts();
    if (end > e->last_seen_ts + POLL_INTERVAL_SEC)
        end = e->last_seen_ts + POLL_INTERVAL_SEC;
    if (end > e->session_started_ts)
        e->total_seconds += (uint64_t)(end - e->session_started_ts);
    e->session_started_ts = 0;
    e->last_seen_ts = end;
    g_dirty = 1;
    pthread_mutex_unlock(&g_lock);
}

/* A kinfo_proc record's accumulated CPU time and stopped state. Overridable so the host selftest
 * compiles this file: macOS's kinfo_proc has neither field. */
#ifndef ACTIVITY_KINFO_RUNTIME_US
#define ACTIVITY_KINFO_RUNTIME_US(ki) ((uint64_t)(ki)->ki_runtime)
#define ACTIVITY_KINFO_STOPPED(ki) ((ki)->ki_stat == SSTOP)
#endif

/* Every title process now, for play_pick(). Returns how many, or -1 when
 * the process list cannot be read (so a failed read is not "nothing runs"). */
static int list_title_procs(play_proc_t *out, int cap) {
    int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PROC, 0};
    size_t buf_size = 0;
    if (sysctl(mib, 4, NULL, &buf_size, NULL, 0) != 0 || buf_size == 0)
        return -1;
    buf_size += buf_size / 4;

    uint8_t *buf = malloc(buf_size);
    if (!buf) return -1;
    if (sysctl(mib, 4, buf, &buf_size, NULL, 0) != 0) {
        free(buf);
        return -1;
    }

    int n = 0;
    for (uint8_t *ptr = buf; ptr < buf + buf_size && n < cap; ) {
        int ki_structsize = *(int *)ptr;
        if (ki_structsize < KINFO_STRUCT_MINSIZE ||
            (size_t)(ptr - buf) + (size_t)ki_structsize > buf_size) break;
        const struct kinfo_proc *ki = (const struct kinfo_proc *)ptr;
        pid_t pid = *(pid_t *)&ptr[KINFO_PID_OFFSET];
        app_info_t info;
        memset(&info, 0, sizeof(info));
        char tid[10];
        /* app_info_title_id validates the shape before handing it over,
         * so a struct-layout mistake yields "no game running" rather
         * than a garbage title id recorded as play time. */
        if (sceKernelGetAppInfo(pid, &info) == 0 &&
            app_info_title_id(&info, tid, sizeof(tid)) &&
            strncmp(tid, "NPXS", 4) != 0) {
            out[n].pid = (int)pid;
            snprintf(out[n].title_id, sizeof(out[n].title_id), "%s", tid);
            out[n].runtime_us = ACTIVITY_KINFO_RUNTIME_US(ki);
            out[n].stopped = ACTIVITY_KINFO_STOPPED(ki);
            n++;
        }
        ptr += ki_structsize;
    }
    free(buf);
    return n;
}

static char g_current_title[TITLE_ID_LEN];
static pid_t g_current_pid;

/* Cleared once the first poll has run. Until then we cannot tell a
 * game that just launched from one that was already playing. */
static int g_first_poll = 1;

static play_proc_t g_prev[PLAY_PICK_MAX];
static int g_nprev;
static int64_t g_prev_mono_us;
static int64_t g_prev_wall;

static int64_t mono_us(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (int64_t)ts.tv_sec * 1000000 + ts.tv_nsec / 1000;
}

static void detect_and_track(void) {
    play_proc_t now_procs[PLAY_PICK_MAX];
    int n = list_title_procs(now_procs, PLAY_PICK_MAX);
    if (n < 0) return; /* unreadable: change nothing */

    int64_t mono = mono_us();
    int64_t interval = g_prev_mono_us > 0 ? mono - g_prev_mono_us : 0;
    int pick = interval > 0
        ? play_pick(now_procs, n, g_prev, g_nprev, (uint64_t)interval)
        : (n == 1 && !now_procs[0].stopped ? 0 : -1);
    /* A poll far later than scheduled means the console slept (or the
     * helper stalled): that gap was not play. Both clocks, because which
     * of them runs on through rest mode is not something to bet on. */
    int64_t wall = now_ts();
    int gap = interval > (int64_t)POLL_INTERVAL_SEC * 3 * 1000000 ||
              (g_prev_wall > 0 && wall - g_prev_wall > POLL_INTERVAL_SEC * 3);
    g_prev_wall = wall;
    int returning = pick >= 0 && play_seen_before(g_prev, g_nprev, &now_procs[pick]);

    memcpy(g_prev, now_procs, sizeof(now_procs[0]) * (size_t)n);
    g_nprev = n;
    g_prev_mono_us = mono;

    if (pick < 0) {
        /* Nothing on screen being played (dashboard, suspended, rest). */
        if (g_current_title[0]) {
            record_exit(g_current_title);
            g_current_pid = 0;
            g_current_title[0] = '\0';
        }
        return;
    }
    const char *title = now_procs[pick].title_id;

    if (g_current_title[0] && strcmp(title, g_current_title) == 0 &&
        g_current_pid == now_procs[pick].pid) {
        if (gap) {
            /* Bank up to the last poll, start again from now. */
            record_exit(g_current_title);
            record_resume(title);
            return;
        }
        /* Same game still being played — update last_seen */
        pthread_mutex_lock(&g_lock);
        entry_t *e = find_entry(g_current_title);
        if (e) {
            e->last_seen_ts = now_ts();
            g_play_dirty = 1;
        }
        pthread_mutex_unlock(&g_lock);
        return;
    }

    /* Another title is being played now */
    if (g_current_title[0]) {
        record_exit(g_current_title);
    }

    strncpy(g_current_title, title, TITLE_ID_LEN - 1);
    g_current_title[TITLE_ID_LEN - 1] = '\0';
    g_current_pid = now_procs[pick].pid;

    if (g_first_poll || returning) {
        /* Already running when we arrived, or back from the background:
         * the time counts, the launch does not. */
        record_resume(title);
    } else {
        record_launch(title);
    }
}

static void *watcher_thread(void *arg) {
    /* Name this thread: the process listing shows a representative
     * thread that is not reliably main, so an unnamed worker makes the
     * whole process read as "payload.elf". See proc_identity.h. */
    proc_name_set_self(PS5UPLOAD2_PROC_NAME);
    (void)arg;
    for (;;) {
        sleep(POLL_INTERVAL_SEC);
        detect_and_track();
        /* After one full poll we have a baseline, so anything new
         * from here really is a launch we witnessed. */
        g_first_poll = 0;

        time_t now = time(NULL);
        pthread_mutex_lock(&g_lock);
        if (activity_save_due(g_dirty, g_play_dirty, (int64_t)(now - g_last_save), power_phase_quiet())) {
            save_state();
            g_dirty = 0;
            g_play_dirty = 0;
            g_last_save = now;
        }
        pthread_mutex_unlock(&g_lock);
    }
    return NULL;
}

/* Flush tracked play time to disk.
 *
 * The watcher only saves every 60s, and a payload swap or shutdown in
 * between silently loses the current session. Called from the shutdown
 * path so an orderly exit keeps what it counted. */
/* Discard all recorded play time.
 *
 * Clears the in-memory table, the in-flight session and the on-disk
 * file in one locked step, so a reset cannot be partially applied and
 * the watcher cannot re-save the old totals underneath it. The current
 * session is dropped too -- resetting and then having the game you are
 * playing immediately re-appear with its old total would not read as a
 * reset.
 *
 * Returns how many titles were removed. */
int activity_reset(void) {
    pthread_mutex_lock(&g_lock);
    int removed = g_count;
    memset(g_entries, 0, sizeof(g_entries));
    g_count = 0;
    g_current_title[0] = '\0';
    save_state();
    pthread_mutex_unlock(&g_lock);
    return removed;
}

void activity_flush(void) {
    pthread_mutex_lock(&g_lock);
    /* Close out the in-flight session first, or the time between the last
     * poll and shutdown is dropped. */
    if (g_current_title[0]) {
        entry_t *e = find_entry(g_current_title);
        if (e && e->session_started_ts > 0) {
            int64_t now = now_ts();
            if (now > e->last_seen_ts) e->last_seen_ts = now;
        }
    }
    save_state();
    pthread_mutex_unlock(&g_lock);
}

void activity_init(void) {
    mkdir(ACTIVITY_DIR, 0777);
    load_state();

    int expected = 0;
    if (atomic_compare_exchange_strong(&g_watcher_running, &expected, 1)) {
        pthread_t thr;
        pthread_attr_t attr;
        pthread_attr_init(&attr);
        pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
        pthread_attr_setstacksize(&attr, 512u * 1024u);
        if (pthread_create(&thr, &attr, watcher_thread, NULL) != 0) {
            atomic_store(&g_watcher_running, 0);
        }
        pthread_attr_destroy(&attr);
    }
}

/* ── title_id -> name ────────────────────────────────────────────────
 *
 * Only the recently-played query was ever sourced from app.db, so it was
 * the only one of the three that could show a title name. The other two
 * sources do not carry one: the process watcher sees a title id and the
 * system logger records appTitleId, and nothing else identifies the game.
 *
 * So the join happens here, once per request, against the same
 * content_db_apps() the recently-played query already uses -- one
 * schema-discovery implementation, not a second guess at app.db's shape.
 * A console whose database will not open falls back to the byte scanner
 * inside content_db_apps(); if even that yields nothing, callers simply
 * get no name and the client keeps showing the title id. */
#define NAME_MAP_MAX 512

typedef struct {
    content_db_app_t *rows;
    int count;
} name_map_t;

static void name_map_load(name_map_t *m) {
    m->rows = NULL;
    m->count = 0;
    content_db_app_t *rows =
        (content_db_app_t *)malloc(sizeof(content_db_app_t) * NAME_MAP_MAX);
    if (!rows) return;
    int n = content_db_apps(rows, NAME_MAP_MAX, NULL);
    if (n <= 0) {
        free(rows);
        return;
    }
    m->rows = rows;
    m->count = n;
}

static void name_map_free(name_map_t *m) {
    free(m->rows);
    m->rows = NULL;
    m->count = 0;
}

/* NULL when the title is not installed -- a game can have play time
 * recorded and then be deleted. Callers omit the field entirely in that
 * case rather than emitting an empty string, so the client can tell
 * "no name known" from "the name is blank". */
static const char *name_map_find(const name_map_t *m, const char *title_id) {
    for (int i = 0; i < m->count; i++) {
        if (strcmp(m->rows[i].title_id, title_id) == 0)
            return m->rows[i].name[0] ? m->rows[i].name : NULL;
    }
    return NULL;
}

/* Append ,"name":"..." when one is known, or nothing at all. Returns the
 * bytes written, or -1 if it would not fit. */
static int append_name_field(char *buf, size_t cap, const char *name) {
    if (!name) return 0;
    char esc[512];
    json_escape(name, esc, sizeof(esc));
    int n = snprintf(buf, cap, ",\"name\":\"%s\"", esc);
    if (n < 0 || (size_t)n >= cap) return -1;
    return n;
}

int activity_get_json(char *buf, size_t cap, size_t *written) {
    /* Read app.db before taking the lock: it is a SQLite open plus a
     * query, and the watcher thread should not wait on it. */
    name_map_t names;
    name_map_load(&names);

    pthread_mutex_lock(&g_lock);

    int64_t now = now_ts();
    /* The game running right now, so a client can say "playing now"
     * without inferring it. The field was in the client's contract but
     * never emitted here, so it always read as empty and the UI could
     * not tell a live session from a finished one. */
    char cur_esc[32];
    json_escape(g_current_title, cur_esc, sizeof(cur_esc));
    int n = snprintf(buf, cap,
                     "{\"now_ts\":%lld,\"current_title\":\"%s\",\"titles\":[",
                     (long long)now, cur_esc);
    if (n < 0 || (size_t)n >= cap) {
        pthread_mutex_unlock(&g_lock);
        name_map_free(&names);
        return -1;
    }

    int first = 1;
    for (int i = 0; i < g_count; i++) {
        entry_t *e = &g_entries[i];
        /* Skip entries with nothing to report — but never skip one with
         * a session open right now.
         *
         * A game adopted at startup (running before we began watching)
         * has no launches and no banked seconds yet, because both are
         * only written when a session ends. Filtering on the stored
         * values alone hid the game the user was actually playing: it
         * appeared as current_title with no row to show for it. */
        if (e->launches == 0 && e->total_seconds == 0 &&
            e->session_started_ts == 0) {
            continue;
        }

        char esc[32];
        json_escape(e->title_id, esc, sizeof(esc));

        uint64_t live_total = e->total_seconds;
        int active = 0;
        if (e->session_started_ts > 0) {
            if (now > e->session_started_ts) live_total += (uint64_t)(now - e->session_started_ts);
            active = 1;
        }

        const char *sep = first ? "" : ",";
        first = 0;

        /* Field names are the client's, not this file's. They used to be
         * "last_played" and "active" here while the engine's
         * ActivityEntry declared last_launch_ts and session_active --
         * and because every field there is #[serde(default)], the
         * mismatch parsed cleanly into zeros instead of failing. The UI
         * showed no last-played date and never lit the Active badge. */
        int more = snprintf(buf + n, cap - (size_t)n,
                "%s{\"title_id\":\"%s\",\"launches\":%llu,"
                "\"total_seconds\":%llu,\"last_launch_ts\":%lld,"
                "\"last_seen_ts\":%lld,\"session_active\":%s",
                sep, esc,
                (unsigned long long)e->launches,
                (unsigned long long)live_total,
                (long long)e->last_launch_ts,
                (long long)e->last_seen_ts,
                active ? "true" : "false");
        /* An entry goes in whole or not at all, with room left for the "]}" after the last one:
         * a reply that filled up after an entry's first half was closed as it stood, an open
         * object inside the list, which the engine could not parse (or, with no room for the
         * "]}", the whole list was answered as an error). */
        const int mark = n;
        if (more < 0 || (size_t)(n + more) + 4 >= cap) {
            n = mark;
            break;
        }
        n += more;

        int nm = append_name_field(buf + n, cap - (size_t)n,
                                   name_map_find(&names, e->title_id));
        if (nm < 0 || (size_t)(n + nm) + 4 >= cap) {
            n = mark;
            break;
        }
        n += nm;

        int close = snprintf(buf + n, cap - (size_t)n, "}");
        if (close < 0 || (size_t)(n + close) + 4 >= cap) {
            n = mark;
            break;
        }
        n += close;
    }

    int end = snprintf(buf + n, cap - (size_t)n, "]}");
    if (end < 0 || (size_t)(n + end) >= cap) {
        pthread_mutex_unlock(&g_lock);
        name_map_free(&names);
        return -1;
    }
    n += end;

    if (written) *written = (size_t)n;
    pthread_mutex_unlock(&g_lock);
    name_map_free(&names);
    return 0;
}

/* Emit a one-line JSON error body. The caller returns 0 either way — an
 * empty result with a reason is a valid answer, not a transport failure. */
static int db_query_err(char *buf, size_t cap, size_t *written,
                        const char *reason) {
    int n = snprintf(buf, cap, "{\"rows\":[],\"source\":\"none\",\"error\":\"%s\"}",
                     reason);
    if (written) *written = (size_t)(n > 0 ? n : 0);
    return 0;
}

/* ── recently played ─────────────────────────────────────────────────── */

static int recently_played_json(char *buf, size_t cap, size_t *written) {
    const int max_rows = 100;
    content_db_app_t *rows =
        (content_db_app_t *)malloc(sizeof(content_db_app_t) * (size_t)max_rows);
    if (!rows) return db_query_err(buf, cap, written, "out of memory");

    const char *source = "scan";
    int count = content_db_apps(rows, max_rows, &source);
    if (count < 0) {
        free(rows);
        return db_query_err(buf, cap, written, "cannot read app.db");
    }

    int n = snprintf(buf, cap, "{\"rows\":[");
    if (n < 0 || (size_t)n >= cap) {
        free(rows);
        return -1;
    }
    int emitted = 0;
    for (int i = 0; i < count; i++) {
        /* Skip Sony's own apps — Media Gallery, Disc Player and friends
         * are not "recently played". Same NPXS rule the play-time
         * watcher uses in find_running_title(). */
        if (strncmp(rows[i].title_id, "NPXS", 4) == 0) continue;

        char esc_tid[32], esc_name[512];
        json_escape(rows[i].title_id, esc_tid, sizeof(esc_tid));
        json_escape(rows[i].name, esc_name, sizeof(esc_name));
        int more = snprintf(buf + n, cap - (size_t)n,
                            "%s{\"title_id\":\"%s\",\"name\":\"%s\"}",
                            emitted ? "," : "", esc_tid, esc_name);
        if (more < 0 || (size_t)(n + more) + 32 >= cap) break;
        n += more;
        emitted++;
    }
    free(rows);

    int end = snprintf(buf + n, cap - (size_t)n, "],\"source\":\"%s\"}",
                       source);
    if (end < 0 || (size_t)(n + end) >= cap) return -1;
    n += end;
    if (written) *written = (size_t)n;
    return 0;
}

/* ── play time ───────────────────────────────────────────────────────── */

/*
 * The console's own play time per title (#1072). Two sources, both read-only:
 *
 *  1. app.db's playedTimeOnConsole: the system's own running total, one row per title in
 *     each user's tbl_iconinfo_<userid>. Summed over the users, so a title two people played
 *     shows the console's total for it.
 *  2. The system logger's sessions (ApplicationSessionEndBi), one JSON document per finished
 *     session in a TEXT column. Its totalFgTime is that SESSION's foreground time, not a
 *     running total: on a 13.60 console one title's rows read 21, 1190, 170 in date order,
 *     and their sum equals app.db's total for every title the log still covers. This used to
 *     keep only the newest row, so a game showed the length of its last session (#1072).
 *     The log is pruned (weeks, not years), so it only fills in titles app.db has no total
 *     for.
 *
 * The console's numbers, not ours: activity_get_json() reports what this payload has watched
 * since it was started, which is a different and much shorter history. Neither source carries
 * a name; the app.db title list is joined in for that.
 */
#define PLAYTIME_MAX_TITLES 256
#define PLAYTIME_MAX_SESSIONS 20000

/* Overridable for the host selftest, like the content-database paths. */
#ifndef ACTIVITY_SL2_DB
#define ACTIVITY_SL2_DB \
    "/system_data/priv/system_logger2/nobackup/database/sl2_log.db"
#endif

typedef struct {
    char tid[16];
    long long console_s;  /* app.db's total over all users; 0 when it keeps none */
    long long sessions_s; /* the logger's sessions, summed */
} playtime_title_t;

typedef struct {
    playtime_title_t *t;
    int n;
} playtime_ctx_t;

static playtime_title_t *playtime_slot(playtime_ctx_t *ctx, const char *tid) {
    for (int i = 0; i < ctx->n; i++)
        if (strcmp(ctx->t[i].tid, tid) == 0) return &ctx->t[i];
    if (ctx->n >= PLAYTIME_MAX_TITLES || strlen(tid) >= sizeof(ctx->t[0].tid)) return NULL;
    playtime_title_t *e = &ctx->t[ctx->n++];
    memset(e, 0, sizeof(*e));
    snprintf(e->tid, sizeof(e->tid), "%s", tid);
    return e;
}

/* A value that cannot be real (negative, or over a century) counts as none. */
#define PLAYTIME_MAX_SECONDS (100LL * 365 * 24 * 3600)
static long long playtime_sane(long long s) {
    return (s > 0 && s < PLAYTIME_MAX_SECONDS) ? s : 0;
}

static int playtime_session_row(void *ctx_, int ncol, const char *const *vals) {
    playtime_ctx_t *ctx = (playtime_ctx_t *)ctx_;
    if (ncol < 1 || !vals[0]) return 0;
    const char *log = vals[0];

    const char *p = strstr(log, "\"appTitleId\":");
    char tid[32] = "";
    if (p) {
        p += 13;
        while (*p == ' ' || *p == '"') p++;
        size_t tl = 0;
        while (tl < sizeof(tid) - 1 && p[tl] && p[tl] != '"') {
            tid[tl] = p[tl];
            tl++;
        }
        tid[tl] = '\0';
    }
    if (!tid[0]) return 0;

    long long fg_time = 0;
    p = strstr(log, "\"totalFgTime\":");
    if (p) fg_time = playtime_sane(strtoll(p + 14, NULL, 10));

    /* Listed even with no time, as before: a title the log names is one the console ran. */
    playtime_title_t *e = playtime_slot(ctx, tid);
    if (e) e->sessions_s = playtime_sane(e->sessions_s + fg_time);
    return 0;
}

static int playtime_console_row(void *ctx_, const char *tid, long long seconds) {
    playtime_ctx_t *ctx = (playtime_ctx_t *)ctx_;
    playtime_title_t *e = playtime_slot(ctx, tid);
    if (e) e->console_s = playtime_sane(e->console_s + playtime_sane(seconds));
    return 0;
}

/* The total to show: the console's own when it keeps one, the logged sessions otherwise. The row
 * says which ("from_log"): the log's sum covers a few weeks and shrinks as it is pruned, and it is
 * all that is left of an uninstalled title, so nothing may be counted on from it (#1381). */
static long long playtime_total(const playtime_title_t *e) {
    return e->console_s > 0 ? e->console_s : e->sessions_s;
}

static int play_time_json(char *buf, size_t cap, size_t *written) {
    playtime_ctx_t ctx;
    ctx.n = 0;
    ctx.t = calloc(PLAYTIME_MAX_TITLES, sizeof(*ctx.t));
    if (!ctx.t) return -1;

    /* Newest session first, so the list reads most recently played first. */
    int sessions = content_db_select_text(
        ACTIVITY_SL2_DB,
        "SELECT log FROM tbl_log WHERE event_id = "
        "'ApplicationSessionEndBi' ORDER BY rowid DESC",
        PLAYTIME_MAX_SESSIONS, &ctx, playtime_session_row);
    int console_rows = content_db_console_play_time(&ctx, playtime_console_row);
    /* It failed part of the way: what it had added is less than the console's own number. */
    if (console_rows < 0)
        for (int i = 0; i < ctx.n; i++) ctx.t[i].console_s = 0;

    if (sessions < 0 && console_rows < 0) {
        free(ctx.t);
        return db_query_err(buf, cap, written,
                            "cannot read the system logger database");
    }

    name_map_t names;
    name_map_load(&names);

    int n = snprintf(buf, cap, "{\"rows\":[");
    if (n < 0 || (size_t)n >= cap) {
        name_map_free(&names);
        free(ctx.t);
        return -1;
    }
    int emitted = 0;
    for (int i = 0; i < ctx.n; i++) {
        const playtime_title_t *e = &ctx.t[i];
        char esc[32];
        json_escape(e->tid, esc, sizeof(esc));
        /* A row goes in whole or not at all (as in activity_get_json): `mark` takes back its
         * first half when the rest does not fit. */
        const int mark = n;
        int more = snprintf(buf + n, cap - (size_t)n,
                            "%s{\"title_id\":\"%s\",\"total_seconds\":%lld",
                            emitted ? "," : "", esc, playtime_total(e));
        if (more < 0 || (size_t)(n + more) + 32 >= cap) break;
        n += more;
        int nm = append_name_field(buf + n, cap - (size_t)n, name_map_find(&names, e->tid));
        if (nm < 0 || (size_t)(n + nm) + 32 >= cap) {
            n = mark;
            break;
        }
        n += nm;
        /* "log_seconds": what the log has of a title whose number is the console's own. A title that
         * began again cannot have been played for longer than that (engine play_totals.rs). */
        int close = e->console_s > 0
                        ? snprintf(buf + n, cap - (size_t)n, ",\"from_log\":false,\"log_seconds\":%lld}", e->sessions_s)
                        : snprintf(buf + n, cap - (size_t)n, ",\"from_log\":true}");
        if (close < 0 || (size_t)(n + close) + 32 >= cap) {
            n = mark;
            break;
        }
        n += close;
        emitted++;
    }
    name_map_free(&names);
    free(ctx.t);

    int end = snprintf(buf + n, cap - (size_t)n, "],\"source\":\"%s\"}",
                       console_rows >= 0 ? "app_db" : "sl2_log");
    if (end < 0 || (size_t)(n + end) >= cap) return -1;
    n += end;
    if (written) *written = (size_t)n;
    return 0;
}

/* ── play sessions ───────────────────────────────────────────────────── */

/*
 * The system logger's finished game sessions one by one (#1433): what play_time adds up, with the
 * day each ended, its seconds in front and who played. Read-only, the same database opened the same
 * way, no Sony call. What the log says is passed on as text: the row's created_date (when the session
 * ended) and the document's appSessionId (which looks like its start). Their form was reported from one
 * console and not measured on ours, so nothing here reads a date out of them; the engine does.
 *
 * Asked as a query's name, so the management handler stays as it is:
 *   play_sessions                    the newest page
 *   play_sessions:<before>           the rows below row <before> (the last reply's "next")
 *   play_sessions:<before>:<limit>   the same, looking at <limit> rows at most; <before> 0: the newest
 * An older helper answers "unknown query" to all of them.
 *
 * {"sessions":[{"title_id":"PPSA01234","created_date":"..","app_session_id":"..","fg_seconds":N,
 *               "users":["..",..]}, ...],
 *  "next":R,"more":bool,"not_games":N,"unreadable":N,"has_date":bool,"user_columns":N,
 *  "source":"sl2_log"}
 *
 * Newest first, a page at a time: a session is listed whole or waits for the next page ("more", which
 * starts below row "next"), so a log of thousands of rows is never cut in silence. Rows that are no
 * game's session are counted and not listed: the system's own apps and dialogs and ids that are no
 * title id ("not_games", the NPXS rule of the watcher above), and rows whose document is no session's
 * ("unreadable"). "has_date" and "user_columns" say which of created_date and user_id0 to user_id3 the
 * table has; without them a session has no day and no users.
 */
#define SESSIONS_EVENT "ApplicationSessionEndBi"
#define SESSIONS_PAGE_ROWS 1000      /* rows looked at for one page, at most */
#define SESSIONS_DOC_MAX (16 * 1024) /* a longer document is not a session's */
#define SESSIONS_DEPTH_MAX 16
#define SESSIONS_DATE_MAX 40         /* a longer created_date is not a date */
#define SESSIONS_USER_MAX 20
#define SESSIONS_ROW_MAX 512         /* one session as JSON: 13+9, 18+2*40, 20+20, 15+19, 10+4*23, 2 */
#define SESSIONS_TAIL_RESERVE 192    /* the reply's end: 143 bytes at most */
#define SESSIONS_MIN_CAP 1024        /* the start, one session and the end always fit */

typedef struct {
    char tid[10];              /* appTitleId when it is a title id, else "" */
    char sid[24];              /* appSessionId when it is a number, else "" */
    long long fg;              /* totalFgTime in whole seconds; 0 when there is none that can be real */
    int tid_at, sid_at, fg_at; /* how deep each was found (1: the document's own keys); 0: not there */
} session_doc_t;

enum { SK_NONE = 0, SK_TITLE, SK_SESSION, SK_FG };

static int session_key(const char *s, size_t n) {
    if (n == 10 && strncmp(s, "appTitleId", 10) == 0) return SK_TITLE;
    if (n == 12 && strncmp(s, "appSessionId", 12) == 0) return SK_SESSION;
    if (n == 11 && strncmp(s, "totalFgTime", 11) == 0) return SK_FG;
    return SK_NONE;
}

static int session_digit(char c) { return c >= '0' && c <= '9'; }

/* The quote that closes the text opened at doc[open] (its index), or 0 when it never closes or a raw
 * control character is in it. *plain: no backslash in it, so the bytes between the quotes are the
 * text itself. */
static size_t session_text_end(const char *doc, size_t len, size_t open, int *plain) {
    *plain = 1;
    for (size_t i = open + 1; i < len; i++) {
        unsigned char c = (unsigned char)doc[i];
        if (c == '"') return i;
        if (c < 0x20) return 0;
        if (c == '\\') {
            *plain = 0;
            i++; /* whatever is escaped is not a closing quote */
        }
    }
    return 0;
}

/* 1 when the `n` bytes at `s` are a JSON number, true, false or null. */
static int session_scalar_ok(const char *s, size_t n) {
    size_t i = 0, digits;
    if ((n == 4 && (strncmp(s, "true", 4) == 0 || strncmp(s, "null", 4) == 0)) ||
        (n == 5 && strncmp(s, "false", 5) == 0))
        return 1;
    if (i < n && s[i] == '-') i++;
    for (digits = 0; i < n && session_digit(s[i]); i++) digits++;
    if (!digits) return 0;
    if (i < n && s[i] == '.') {
        for (i++, digits = 0; i < n && session_digit(s[i]); i++) digits++;
        if (!digits) return 0;
    }
    if (i < n && (s[i] == 'e' || s[i] == 'E')) {
        i++;
        if (i < n && (s[i] == '+' || s[i] == '-')) i++;
        for (digits = 0; i < n && session_digit(s[i]); i++) digits++;
        if (!digits) return 0;
    }
    return i == n;
}

/* The whole seconds of a JSON number: 0 for one below zero, with an exponent or longer than any real
 * count of seconds. */
static long long session_seconds(const char *s, size_t n) {
    long long v = 0;
    size_t i = 0;
    for (; i < n && session_digit(s[i]); i++) {
        if (i >= 15) return 0;
        v = v * 10 + (s[i] - '0');
    }
    if (i == 0) return 0;
    for (size_t j = i; j < n; j++)
        if (s[j] == 'e' || s[j] == 'E') return 0;
    return v;
}

/* `out` gets the `n` bytes at `s` when they are 1 to 20 digits, else "". */
static void session_digits(char *out, size_t cap, const char *s, size_t n) {
    out[0] = '\0';
    if (n == 0 || n > 20 || n >= cap) return;
    for (size_t i = 0; i < n; i++)
        if (!session_digit(s[i])) return;
    memcpy(out, s, n);
    out[n] = '\0';
}

/* The value of `key`, found `depth` deep. The same key nearer the document's own level wins, so a
 * record kept inside it (the session before, say) is never taken for the session. */
static void session_take(session_doc_t *d, int key, int depth, const char *s, size_t n, int text, int plain) {
    if (key == SK_TITLE && text && (!d->tid_at || depth < d->tid_at)) {
        char t[10];
        d->tid_at = depth;
        d->tid[0] = '\0';
        if (plain && n == 9) {
            memcpy(t, s, 9);
            t[9] = '\0';
            if (app_info_title_id_valid(t)) memcpy(d->tid, t, sizeof(t));
        }
    } else if (key == SK_SESSION && (!d->sid_at || depth < d->sid_at)) {
        d->sid_at = depth;
        session_digits(d->sid, sizeof(d->sid), s, plain ? n : 0);
    } else if (key == SK_FG && (!d->fg_at || depth < d->fg_at)) {
        d->fg_at = depth;
        d->fg = text ? 0 : playtime_sane(session_seconds(s, n)); /* a text is no count of seconds */
    }
}

/*
 * Reads one session's document without trusting it. The whole text is walked as JSON (texts with
 * their escapes, objects and lists in order, at most SESSIONS_DEPTH_MAX deep), and only a text that
 * a colon follows is a key: a key's name inside a text's value never matches, which a search for
 * "appTitleId": in the document could not promise. Returns 0 and what it found, or -1 for a document
 * that is not one whole JSON object, or is longer than a session's ever is.
 */
static int session_doc_read(const char *doc, session_doc_t *d) {
    /* What may come next: a value; the first of an object or a list, or its end; a key; the colon
     * after it; a comma or the end of what is open; nothing more. */
    enum { W_VALUE, W_FIRST, W_KEY, W_COLON, W_AFTER, W_END };
    char open[SESSIONS_DEPTH_MAX];
    size_t len = 0, i = 0;
    int depth = 0, want = W_VALUE, key = SK_NONE;

    memset(d, 0, sizeof(*d));
    while (len <= SESSIONS_DOC_MAX && doc[len]) len++;
    if (len > SESSIONS_DOC_MAX) return -1;

    while (i < len) {
        char c = doc[i];
        if (c == ' ' || c == '\t' || c == '\n' || c == '\r') {
            i++;
            continue;
        }
        if (want == W_END) return -1; /* something after the document */
        if (want == W_COLON) {
            if (c != ':') return -1;
            i++;
            want = W_VALUE;
            continue;
        }
        if (want == W_AFTER || want == W_FIRST) {
            const int in_object = open[depth - 1] == '{';
            if (c == (in_object ? '}' : ']')) {
                i++;
                depth--;
                want = depth ? W_AFTER : W_END;
                continue;
            }
            if (want == W_AFTER) {
                if (c != ',') return -1;
                i++;
                want = in_object ? W_KEY : W_VALUE;
                continue;
            }
            want = in_object ? W_KEY : W_VALUE; /* its first one: read below */
        }
        if (want == W_KEY) {
            int plain;
            size_t end = c == '"' ? session_text_end(doc, len, i, &plain) : 0;
            if (!end) return -1;
            key = plain ? session_key(doc + i + 1, end - i - 1) : SK_NONE;
            i = end + 1;
            want = W_COLON;
            continue;
        }
        /* A value. */
        if (c == '{' || c == '[') {
            if (depth >= SESSIONS_DEPTH_MAX) return -1;
            open[depth++] = c;
            key = SK_NONE; /* an object or a list is none of the three */
            i++;
            want = W_FIRST;
            continue;
        }
        if (depth == 0) return -1; /* a session's document is an object */
        if (c == '"') {
            int plain;
            size_t end = session_text_end(doc, len, i, &plain);
            if (!end) return -1;
            session_take(d, key, depth, doc + i + 1, end - i - 1, 1, plain);
            i = end + 1;
        } else {
            size_t s = i;
            while (i < len && doc[i] != ',' && doc[i] != '}' && doc[i] != ']' && doc[i] != ' ' &&
                   doc[i] != '\t' && doc[i] != '\n' && doc[i] != '\r')
                i++;
            if (!session_scalar_ok(doc + s, i - s)) return -1;
            session_take(d, key, depth, doc + s, i - s, 0, 1);
        }
        key = SK_NONE;
        want = W_AFTER;
    }
    return want == W_END && open[0] == '{' ? 0 : -1;
}

/* Which of the columns a session is read from the log's table has. */
typedef struct {
    int has_log, has_event, has_date;
    int users[4];
    char names[256]; /* every column's name, for the helper's log */
} sessions_cols_t;

/* `out` gets `in` when it is short and plain enough to be a name, a date or a number (printable
 * ASCII, at most `cap` - 1 bytes), else "". A quote or a backslash can be in it. */
static void session_plain(const char *in, char *out, size_t cap) {
    size_t n = 0;
    out[0] = '\0';
    if (!in) return;
    for (; in[n]; n++) {
        unsigned char c = (unsigned char)in[n];
        if (n + 1 >= cap || c < 0x20 || c > 0x7e) return;
    }
    memcpy(out, in, n);
    out[n] = '\0';
}

/* Adds `word` to the comma separated `list` while whole words fit. */
static void session_list_add(char *list, size_t cap, const char *word, char sep) {
    size_t at = strlen(list);
    int k = snprintf(list + at, cap - at, "%s%s", at ? (sep == '|' ? "|" : ",") : "", word);
    if (k < 0 || (size_t)k >= cap - at) list[at] = '\0';
}

static int sessions_col_row(void *ctx_, int ncol, const char *const *vals) {
    sessions_cols_t *c = (sessions_cols_t *)ctx_;
    char name[32];
    if (ncol < 2 || !vals[1]) return 0;
    if (strcasecmp(vals[1], "log") == 0) c->has_log = 1;
    else if (strcasecmp(vals[1], "event_id") == 0) c->has_event = 1;
    else if (strcasecmp(vals[1], "created_date") == 0) c->has_date = 1;
    else if (strcasecmp(vals[1], "user_id0") == 0) c->users[0] = 1;
    else if (strcasecmp(vals[1], "user_id1") == 0) c->users[1] = 1;
    else if (strcasecmp(vals[1], "user_id2") == 0) c->users[2] = 1;
    else if (strcasecmp(vals[1], "user_id3") == 0) c->users[3] = 1;
    session_plain(vals[1], name, sizeof(name));
    if (name[0] && !strchr(name, '"') && !strchr(name, '\\'))
        session_list_add(c->names, sizeof(c->names), name, ',');
    return 0;
}

/* 1 when a user column's value can be passed on: 1 to SESSIONS_USER_MAX letters, digits, '-' or '_'. */
static int session_user_ok(const char *v) {
    size_t n = 0;
    for (; v[n]; n++) {
        char c = v[n];
        if (n >= SESSIONS_USER_MAX) return 0;
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '-' || c == '_'))
            return 0;
    }
    return n > 0;
}

/* One session as JSON into `out`, `date` and `users` as the row has them. Returns the bytes written, or
 * -1 when they do not fit (they always do: every part has its bound). */
static int session_json(char *out, size_t cap, const session_doc_t *d, const char *date,
                        const char *const *users, int comma) {
    char day[SESSIONS_DATE_MAX + 1], esc[2 * SESSIONS_DATE_MAX + 4];
    session_plain(date, day, sizeof(day));
    json_escape(day, esc, sizeof(esc));
    int n = snprintf(out, cap,
                     "%s{\"title_id\":\"%s\",\"created_date\":\"%s\",\"app_session_id\":\"%s\","
                     "\"fg_seconds\":%lld,\"users\":[",
                     comma ? "," : "", d->tid, esc, d->sid, d->fg);
    if (n < 0 || (size_t)n >= cap) return -1;
    for (int u = 0, listed = 0; u < 4; u++) {
        if (!users[u] || !session_user_ok(users[u])) continue;
        int k = snprintf(out + n, cap - (size_t)n, "%s\"%s\"", listed++ ? "," : "", users[u]);
        if (k < 0 || (size_t)(n + k) >= cap) return -1;
        n += k;
    }
    int k = snprintf(out + n, cap - (size_t)n, "]}");
    if (k < 0 || (size_t)(n + k) >= cap) return -1;
    return n + k;
}

/* The day a row's created_date names when it begins like one ("2026-09-11", also with slashes): 1 and
 * the day in `out`, else 0. Reading any other form is the engine's work. */
static int session_day(const char *date, char out[11]) {
    static const char form[] = "dddd-dd-dd";
    out[0] = '\0';
    for (int i = 0; i < 10; i++) {
        char c = date[i];
        if (form[i] == 'd' ? !session_digit(c) : (c != '-' && c != '/')) return 0;
    }
    for (int i = 0; i < 10; i++) out[i] = form[i] == 'd' ? date[i] : '-';
    out[10] = '\0';
    return 1;
}

typedef struct {
    char *buf;
    size_t cap;
    size_t n;        /* the reply so far */
    int limit;       /* rows to look at */
    int rows, listed, not_games, unreadable;
    long long next;  /* the last row looked at */
    int more;        /* rows wait below it */
    /* For the helper's log, never for the reply: how many of the sessions listed have a day this file
     * can read, the newest and the oldest of those days, a date as the log writes it (for its form),
     * and how long a session id is. */
    int with_day;
    char newest[11], oldest[11];
    char date[SESSIONS_DATE_MAX + 1];
    int sid_digits;
} sessions_page_t;

/* A row of the page: rowid, log, created_date, user_id0 to user_id3 (NULL for a column the table has
 * not). */
static int sessions_row(void *ctx_, int ncol, const char *const *vals) {
    sessions_page_t *pg = (sessions_page_t *)ctx_;
    session_doc_t d;
    if (ncol < 7 || !vals[0]) return 0;
    if (pg->rows >= pg->limit) {
        pg->more = 1; /* a full page: this row starts the next one */
        return 1;
    }
    memset(&d, 0, sizeof(d));
    const int read = vals[1] && session_doc_read(vals[1], &d) == 0 && d.tid_at;
    if (read && d.tid[0] && strncmp(d.tid, "NPXS", 4) != 0) {
        char one[SESSIONS_ROW_MAX], date[SESSIONS_DATE_MAX + 1], day[11];
        int len = session_json(one, sizeof(one), &d, vals[2], vals + 3, pg->listed > 0);
        if (len < 0) {
            pg->unreadable++;
        } else if (pg->n + (size_t)len + SESSIONS_TAIL_RESERVE > pg->cap) {
            pg->more = 1; /* whole or not at all: it waits for the next page */
            return 1;
        } else {
            memcpy(pg->buf + pg->n, one, (size_t)len);
            pg->n += (size_t)len;
            pg->listed++;
            session_plain(vals[2], date, sizeof(date));
            if (date[0] && !pg->date[0]) memcpy(pg->date, date, sizeof(date));
            if (session_day(date, day)) {
                if (pg->with_day++ == 0) memcpy(pg->newest, day, sizeof(day));
                memcpy(pg->oldest, day, sizeof(day));
            }
            if (!pg->sid_digits) pg->sid_digits = (int)strlen(d.sid);
        }
    } else if (read) {
        pg->not_games++;
    } else {
        pg->unreadable++;
    }
    pg->rows++;
    pg->next = strtoll(vals[0], NULL, 10);
    return 0;
}

/* The cursor after "play_sessions": nothing, ":<before>" or ":<before>:<limit>". Returns 0, or -1 when
 * it is none of them. */
static int sessions_cursor(const char *s, long long *before, int *limit) {
    long long v = 0;
    int digits = 0;
    *before = 0;
    *limit = SESSIONS_PAGE_ROWS;
    if (*s == '\0') return 0;
    if (*s++ != ':') return -1;
    for (; session_digit(*s); s++) {
        if (++digits > 18) return -1;
        v = v * 10 + (*s - '0');
    }
    if (!digits) return -1;
    *before = v;
    if (*s == '\0') return 0;
    if (*s++ != ':') return -1;
    for (v = 0, digits = 0; session_digit(*s); s++) {
        if (++digits > 4) return -1;
        v = v * 10 + (*s - '0');
    }
    if (!digits || *s != '\0' || v < 1 || v > SESSIONS_PAGE_ROWS) return -1;
    *limit = (int)v;
    return 0;
}

/* ── what a bug report can say of a log we have not seen ──
 *
 * How far back a console's log reaches, and in which form it writes a day, is known from one report
 * and one console of ours (#1433). So every page sent leaves a line in the helper's log (stderr.log,
 * which a bug report copies): counts, the days it reaches from and to, and the FORM of a date. Never a
 * game, a user or a time of day. */

/* A date's form and nothing of what it says: every digit as a 9 and every letter as an a (T and Z,
 * which a date is written with, stay), the signs between them as they are
 * ("9999-99-99 99:99:99.999"). */
static void session_form(const char *date, char *out, size_t cap) {
    size_t n = 0;
    for (; date[n] && n + 1 < cap; n++) {
        char c = date[n];
        if (session_digit(c)) c = '9';
        else if (c == '"' || c == '\\') c = '?';
        else if (((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')) && c != 'T' && c != 'Z') c = 'a';
        out[n] = c;
    }
    out[n] = '\0';
}

static atomic_int g_sessions_page; /* pages sent since a reading began at the newest row */

static void sessions_page_line(char *out, size_t cap, const sessions_page_t *pg, const sessions_cols_t *cols,
                               int page, int from_newest) {
    char form[SESSIONS_DATE_MAX + 1];
    const char *none = pg->listed ? "?" : "none";
    session_form(pg->date, form, sizeof(form));
    snprintf(out, cap,
             "[activity] play sessions: page %d%s: %d rows read, %d listed (%d with a day), %d no games, "
             "%d unreadable, %s; days %s to %s; date like \"%s\", session id of %d digits, %d user columns",
             page, from_newest ? " (from the newest)" : "", pg->rows, pg->listed, pg->with_day,
             pg->not_games, pg->unreadable, pg->more ? "more below" : "the log ends here",
             pg->with_day ? pg->oldest : none, pg->with_day ? pg->newest : none,
             cols->has_date ? form : "(no such column)", pg->sid_digits,
             cols->users[0] + cols->users[1] + cols->users[2] + cols->users[3]);
}

typedef struct {
    char text[256];
    int found; /* the settings row was read; among the names: there is an event_id column */
} sessions_words_t;

/* The settings row's values, '|' between them: plain short ones as they are, "-" for none, "?" for
 * the rest. */
static int sessions_values_row(void *ctx_, int ncol, const char *const *vals) {
    sessions_words_t *w = (sessions_words_t *)ctx_;
    for (int i = 0; i < ncol && i < 12; i++) {
        char v[32];
        session_plain(vals[i], v, sizeof(v));
        if (strchr(v, '"') || strchr(v, '\\') || strchr(v, '|')) v[0] = '\0';
        session_list_add(w->text, sizeof(w->text), !vals[i] ? "-" : v[0] ? v : "?", '|');
    }
    w->found = 1;
    return 1; /* one row */
}

/* A column's name, of PRAGMA table_info. */
static int sessions_names_row(void *ctx_, int ncol, const char *const *vals) {
    sessions_words_t *w = (sessions_words_t *)ctx_;
    char v[32];
    if (ncol < 2 || !vals[1]) return 0;
    session_plain(vals[1], v, sizeof(v));
    if (v[0] && !strchr(v, '"') && !strchr(v, '\\')) session_list_add(w->text, sizeof(w->text), v, ',');
    if (strcasecmp(vals[1], "event_id") == 0) w->found = 1;
    return 0;
}

/* COUNT(*), MIN(rowid), MAX(rowid). */
static int sessions_count_row(void *ctx_, int ncol, const char *const *vals) {
    long long *v = (long long *)ctx_;
    for (int i = 0; i < ncol && i < 3; i++) v[i] = vals[i] ? strtoll(vals[i], NULL, 10) : 0;
    return 1;
}

/* What the log holds of this kind of row, and what its own table of settings says of it: a log at a
 * limit named there has dropped older sessions (one console's was reported to keep 3,500 such rows
 * at most). Counts, column names and the system's own settings only. */
static void sessions_facts_line(char *out, size_t cap, const sessions_cols_t *cols) {
    sessions_words_t names = {"", 0}, row = {"", 0};
    long long count[3] = {-1, 0, 0};
    char rows[96] = "rows not counted", at_limit[64] = "";

    if (content_db_select_text(ACTIVITY_SL2_DB,
                               "SELECT COUNT(*), MIN(rowid), MAX(rowid) FROM tbl_log WHERE event_id = '"
                               SESSIONS_EVENT "'",
                               1, count, sessions_count_row) > 0)
        snprintf(rows, sizeof(rows), "%lld rows of this kind, row ids %lld to %lld", count[0], count[1],
                 count[2]);
    if (content_db_select_text(ACTIVITY_SL2_DB, "PRAGMA table_info(tbl_config)", 64, &names,
                               sessions_names_row) > 0 &&
        names.found)
        (void)content_db_select_text(ACTIVITY_SL2_DB,
                                     "SELECT * FROM tbl_config WHERE event_id = '" SESSIONS_EVENT "'", 1, &row,
                                     sessions_values_row);
    /* A number in the settings row that the count has reached is the limit, as far as this can tell. */
    for (const char *p = row.text; count[0] >= 100 && p && *p; p = strchr(p, '|'), p = p ? p + 1 : p) {
        char *end = NULL;
        long long v = strtoll(p, &end, 10);
        if (end != p && (*end == '|' || *end == '\0') && v >= 100 && count[0] >= v)
            snprintf(at_limit, sizeof(at_limit), "; the rows have reached the %lld there", v);
    }
    snprintf(out, cap, "[activity] play sessions log: %s; columns %s; settings (%s): %s%s", rows,
             cols->names[0] ? cols->names : "?", names.text[0] ? names.text : "not read",
             row.found ? row.text : "none for this kind", at_limit);
}

#define SESSIONS_FACTS_EVERY_US (6LL * 3600 * 1000000)
static _Atomic int64_t g_sessions_facts_us; /* when the line above was last written; 0: not yet */

/* A page's line goes to the log unless it says what the last one said less than an hour ago: the engine
 * looks at the newest rows with every play-time reading, and the same line each time would be a write
 * to the console's drive for nothing. */
#define SESSIONS_SAME_LINE_US (3600LL * 1000000)
static pthread_mutex_t g_sessions_log_lock = PTHREAD_MUTEX_INITIALIZER;
static char g_sessions_last_line[640]; /* under the lock, as the time below */
static int64_t g_sessions_last_us;

static void sessions_log(const char *line) {
    const int64_t now = mono_us();
    pthread_mutex_lock(&g_sessions_log_lock);
    const int same = g_sessions_last_us != 0 && now - g_sessions_last_us < SESSIONS_SAME_LINE_US &&
                     strcmp(line, g_sessions_last_line) == 0;
    if (!same) {
        snprintf(g_sessions_last_line, sizeof(g_sessions_last_line), "%s", line);
        g_sessions_last_us = now ? now : 1;
    }
    pthread_mutex_unlock(&g_sessions_log_lock);
    if (!same) fprintf(stderr, "%s\n", line);
}

static int play_sessions_json(const char *cursor, char *buf, size_t cap, size_t *written) {
    static const char *const user_col[4] = {"user_id0", "user_id1", "user_id2", "user_id3"};
    sessions_cols_t cols;
    sessions_page_t pg;
    char sql[320], below[48] = "", line[640];
    long long before;
    int limit;

    if (cap < SESSIONS_MIN_CAP) return -1;
    if (sessions_cursor(cursor, &before, &limit) != 0) return db_query_err(buf, cap, written, "bad cursor");

    memset(&cols, 0, sizeof(cols));
    if (content_db_select_text(ACTIVITY_SL2_DB, "PRAGMA table_info(tbl_log)", 64, &cols, sessions_col_row) < 0)
        return db_query_err(buf, cap, written, "cannot read the system logger database");
    if (!cols.has_log || !cols.has_event)
        return db_query_err(buf, cap, written, "the system logger database has no session log");

    /* Only this file's own names and a number go into the statement. */
    if (before > 0) snprintf(below, sizeof(below), " AND rowid < %lld", before);
    int k = snprintf(sql, sizeof(sql),
                     "SELECT rowid, log, %s, %s, %s, %s, %s FROM tbl_log WHERE event_id = '" SESSIONS_EVENT
                     "'%s ORDER BY rowid DESC",
                     cols.has_date ? "created_date" : "NULL", cols.users[0] ? user_col[0] : "NULL",
                     cols.users[1] ? user_col[1] : "NULL", cols.users[2] ? user_col[2] : "NULL",
                     cols.users[3] ? user_col[3] : "NULL", below);
    if (k < 0 || (size_t)k >= sizeof(sql)) return -1;

    memset(&pg, 0, sizeof(pg));
    pg.buf = buf;
    pg.cap = cap;
    pg.limit = limit;
    pg.next = before;
    pg.n = (size_t)snprintf(buf, cap, "{\"sessions\":[");
    /* One row past the page, so "more" is known and not guessed. */
    if (content_db_select_text(ACTIVITY_SL2_DB, sql, limit + 1, &pg, sessions_row) < 0)
        return db_query_err(buf, cap, written, "cannot read the system logger database");
    if (!pg.more) {
        /* The walk ended. It ends the same way when a step fails (the logger writing, a damaged
         * page), and the engine takes a page without "more" for the log's oldest rows: only a count
         * says that none is left below. */
        long long left[3] = {-1, 0, 0};
        below[0] = '\0';
        if (pg.next > 0) snprintf(below, sizeof(below), " AND rowid < %lld", pg.next);
        k = snprintf(sql, sizeof(sql), "SELECT COUNT(*) FROM tbl_log WHERE event_id = '" SESSIONS_EVENT "'%s",
                     below);
        if (k < 0 || (size_t)k >= sizeof(sql) ||
            content_db_select_text(ACTIVITY_SL2_DB, sql, 1, left, sessions_count_row) <= 0 || left[0] < 0 ||
            (left[0] > 0 && pg.rows == 0))
            return db_query_err(buf, cap, written, "cannot read the system logger database");
        if (left[0] > 0) pg.more = 1; /* the next page goes on below the last row that was read */
    }

    int end = snprintf(buf + pg.n, cap - pg.n,
                       "],\"next\":%lld,\"more\":%s,\"not_games\":%d,\"unreadable\":%d,\"has_date\":%s,"
                       "\"user_columns\":%d,\"source\":\"sl2_log\"}",
                       pg.next, pg.more ? "true" : "false", pg.not_games, pg.unreadable,
                       cols.has_date ? "true" : "false",
                       cols.users[0] + cols.users[1] + cols.users[2] + cols.users[3]);
    if (end < 0 || pg.n + (size_t)end >= cap) return -1;
    if (written) *written = pg.n + (size_t)end;

    if (before == 0) atomic_store(&g_sessions_page, 0);
    sessions_page_line(line, sizeof(line), &pg, &cols, atomic_fetch_add(&g_sessions_page, 1) + 1, before == 0);
    sessions_log(line);
    if (before == 0) {
        /* The log's own numbers, now and then: three more reads of it, so not with every page. */
        const int64_t now = mono_us(), last = atomic_load(&g_sessions_facts_us);
        if (last == 0 || now - last >= SESSIONS_FACTS_EVERY_US) {
            atomic_store(&g_sessions_facts_us, now ? now : 1);
            sessions_facts_line(line, sizeof(line), &cols);
            fprintf(stderr, "%s\n", line);
        }
    }
    return 0;
}

int activity_db_query_json(const char *query, char *buf, size_t cap,
                           size_t *written) {
    if (!query || !buf || cap == 0) return -1;
    if (strcmp(query, "recently_played") == 0)
        return recently_played_json(buf, cap, written);
    if (strcmp(query, "play_time") == 0)
        return play_time_json(buf, cap, written);
    if (strncmp(query, "play_sessions", 13) == 0 && (query[13] == '\0' || query[13] == ':'))
        return play_sessions_json(query + 13, buf, cap, written);
    return db_query_err(buf, cap, written, "unknown query");
}
