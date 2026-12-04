#include "fakelib_overlay.h"

#include "app_info.h"
#include "fakelib_overlay_paths.h"
#include "proc_list.h"
#include "shell_builtin.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/event.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <sys/uio.h>
#include <time.h>
#include <unistd.h>

#include "proc_identity.h"
#include "config.h"
#include "start_trace.h"
#include <signal.h>
#define OVERLAY_PATH_MAX 1024
/* The overlay in place right now: "<pid>\n<title id>\n<target>\n". Written when it is mounted and
 * removed when it is taken down, so a helper that exits (a resend, an update) while the game still
 * runs leaves it mounted, and the next helper adopts it and takes it down when the game exits. */
#define OVERLAY_RECORD PS5UPLOAD2_RUNTIME_DIR "/fakelib_overlay"
#define IOVEC_ENTRY(x) { (void *)(x), (x) ? strlen(x) + 1 : 0 }
#define IOVEC_SIZE(x) (sizeof(x) / sizeof((x)[0]))

typedef struct overlay_state {
    pthread_mutex_t mutex;
    pthread_t thread;
    int started;
    volatile int stop;
    char state[16];
    char title_id[10];
    char error[96];
    char mounted_on[OVERLAY_PATH_MAX];
    pid_t mounted_pid; /* the game the overlay is for */
} overlay_state_t;

static overlay_state_t g_overlay = {
    .mutex = PTHREAD_MUTEX_INITIALIZER,
    .state = "idle",
};

static void set_state(const char *state, const char *title_id, const char *error) {
    pthread_mutex_lock(&g_overlay.mutex);
    snprintf(g_overlay.state, sizeof(g_overlay.state), "%s", state ? state : "idle");
    snprintf(g_overlay.title_id, sizeof(g_overlay.title_id), "%s", title_id ? title_id : "");
    snprintf(g_overlay.error, sizeof(g_overlay.error), "%s", error ? error : "");
    pthread_mutex_unlock(&g_overlay.mutex);
}

static int find_sandbox(const char *title_id, char *sandbox, size_t cap) {
    DIR *dir = opendir("/mnt/sandbox");
    if (!dir) return 0;
    int best = -1;
    struct dirent *entry;
    while ((entry = readdir(dir)) != NULL) {
        char found[10];
        if (!fakelib_overlay_title_from_sandbox(entry->d_name, found, sizeof(found)) ||
            strcmp(found, title_id) != 0) continue;
        int number = atoi(entry->d_name + 10);
        if (number >= best && strlen(entry->d_name) + 1 <= cap) {
            best = number;
            snprintf(sandbox, cap, "%s", entry->d_name);
        }
    }
    closedir(dir);
    return best >= 0;
}

static int resolve_paths(const char *title_id, char *source, size_t source_cap,
                         char *target, size_t target_cap) {
    char sandbox[32];
    if (!find_sandbox(title_id, sandbox, sizeof(sandbox))) return 0;
    if (snprintf(source, source_cap, "/mnt/sandbox/%s/app0/fakelib", sandbox) >=
        (int)source_cap) return 0;
    struct stat st;
    if (stat(source, &st) != 0 || !S_ISDIR(st.st_mode)) return 0;

    char root[OVERLAY_PATH_MAX];
    if (snprintf(root, sizeof(root), "/mnt/sandbox/%s", sandbox) >= (int)sizeof(root)) return 0;
    DIR *dir = opendir(root);
    if (!dir) return 0;
    int found = 0;
    struct dirent *entry;
    while ((entry = readdir(dir)) != NULL) {
        if (!fakelib_overlay_run_dir_ok(entry->d_name)) continue;
        int n = snprintf(target, target_cap, "%s/%s/common/lib", root, entry->d_name);
        if (n < 0 || (size_t)n >= target_cap) continue;
        if (stat(target, &st) == 0 && S_ISDIR(st.st_mode)) { found = 1; break; }
    }
    closedir(dir);
    return found;
}

static void watch_for_exit(int kq, pid_t pid);

static int target_is_unionfs(const char *target) {
    struct statfs *mounts = NULL;
    int count = mntinfo_snapshot(&mounts);
    int found = 0;
    for (int i = 0; i < count; i++) {
        if (fakelib_overlay_target_matches(mounts[i].f_mntonname,
                                           mounts[i].f_fstypename, target)) {
            found = 1;
            break;
        }
    }
    free(mounts);
    return found;
}

static int mount_overlay(const char *source, const char *target) {
    struct iovec iov[] = {
        IOVEC_ENTRY("fstype"), IOVEC_ENTRY("unionfs"),
        IOVEC_ENTRY("from"), IOVEC_ENTRY(source),
        IOVEC_ENTRY("fspath"), IOVEC_ENTRY(target),
    };
    start_tracef("UNIONFS_MOUNT_BEGIN %s", target);
    int rc = nmount(iov, IOVEC_SIZE(iov), 0);
    start_tracef("UNIONFS_MOUNT_END %s rc=%d errno=%d", target, rc, rc != 0 ? errno : 0);
    return rc;
}

/* A file for the helper's own state, opened for writing: owner read/write, others read only
 * (fopen's 0666 less the umask could leave it writable by any process). */
static FILE *open_state_file(const char *path) {
    int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    FILE *f;
    if (fd < 0) return NULL;
    f = fdopen(fd, "w");
    if (!f) close(fd);
    return f;
}

static void record_write(pid_t pid, const char *title_id, const char *target) {
    char tmp[sizeof(OVERLAY_RECORD) + 8];
    FILE *f;
    snprintf(tmp, sizeof tmp, "%s.tmp", OVERLAY_RECORD);
    f = open_state_file(tmp);
    if (!f) return;
    fprintf(f, "%d\n%s\n%s\n", (int)pid, title_id ? title_id : "", target);
    if (fclose(f) == 0) (void)rename(tmp, OVERLAY_RECORD);
    else (void)unlink(tmp);
}

/* 1 with the fields filled when a record is present and well formed. */
static int record_read(pid_t *pid, char *title_id, size_t tcap, char *target, size_t cap) {
    char line[OVERLAY_PATH_MAX + 2];
    FILE *f = fopen(OVERLAY_RECORD, "r");
    int ok = 0;
    if (!f) return 0;
    if (fgets(line, sizeof line, f)) {
        *pid = (pid_t)atoi(line);
        if (fgets(line, sizeof line, f)) {
            line[strcspn(line, "\n")] = '\0';
            snprintf(title_id, tcap, "%s", line);
            if (fgets(line, sizeof line, f)) {
                line[strcspn(line, "\n")] = '\0';
                snprintf(target, cap, "%s", line);
                ok = *pid > 0 && target[0] == '/';
            }
        }
    }
    fclose(f);
    return ok;
}

static void cleanup_mount(void) {
    char target[OVERLAY_PATH_MAX];
    pthread_mutex_lock(&g_overlay.mutex);
    snprintf(target, sizeof(target), "%s", g_overlay.mounted_on);
    g_overlay.mounted_on[0] = '\0';
    g_overlay.mounted_pid = 0;
    pthread_mutex_unlock(&g_overlay.mutex);
    if (target[0]) (void)start_trace_unmount(target, MNT_FORCE, "fakelib_cleanup");
    (void)unlink(OVERLAY_RECORD);
}

/* On exit: the overlay stays while its game runs (unmounting a running game's libraries crashes
 * it); the record lets the next helper take it over. */
static void release_on_exit(void) {
    pid_t pid;
    pthread_mutex_lock(&g_overlay.mutex);
    pid = g_overlay.mounted_on[0] ? g_overlay.mounted_pid : 0;
    pthread_mutex_unlock(&g_overlay.mutex);
    if (pid > 0 && kill(pid, 0) == 0) {
        fprintf(stderr, "[fakelib] exit: the game (pid %d) still runs; its overlay stays for the next helper\n",
                (int)pid);
        return;
    }
    cleanup_mount();
}

/* At start: an overlay a previous helper left for a game that still runs is ours to watch and take
 * down; one whose game is gone is taken down now. */
static void adopt_left_overlay(int kq) {
    pid_t pid = 0;
    char title_id[16] = {0}, target[OVERLAY_PATH_MAX] = {0};
    if (!record_read(&pid, title_id, sizeof title_id, target, sizeof target)) {
        (void)unlink(OVERLAY_RECORD);
        return;
    }
    if (!target_is_unionfs(target)) {
        (void)unlink(OVERLAY_RECORD);
        return;
    }
    if (kill(pid, 0) == 0) {
        pthread_mutex_lock(&g_overlay.mutex);
        snprintf(g_overlay.mounted_on, sizeof(g_overlay.mounted_on), "%s", target);
        g_overlay.mounted_pid = pid;
        pthread_mutex_unlock(&g_overlay.mutex);
        set_state("mounted", title_id, NULL);
        watch_for_exit(kq, pid);
        fprintf(stderr, "[fakelib] adopted the overlay a previous helper left for %s (pid %d)\n", title_id, (int)pid);
        return;
    }
    fprintf(stderr, "[fakelib] the overlay left for %s outlived its game; taking it down\n", title_id);
    (void)start_trace_unmount(target, MNT_FORCE, "fakelib_adopt");
    (void)unlink(OVERLAY_RECORD);
}

/* Is the unionfs already on `target` the one WE mounted?
 *
 * A game execs more than once per launch, so the second pass sees the overlay
 * the first pass created. Reporting that as "an external BackPork is active"
 * sent a user hunting for a payload that was not running: the kernel line
 * `unionfs_domount: The same unionfs mount is prohibited` is OUR second
 * attempt, and it is benign — titles that log it launch fine. */
static int overlay_is_ours(const char *target) {
    int ours;
    pthread_mutex_lock(&g_overlay.mutex);
    ours = g_overlay.mounted_on[0] && strcmp(g_overlay.mounted_on, target) == 0;
    pthread_mutex_unlock(&g_overlay.mutex);
    return ours;
}

/* Ask to be told when this process exits.
 *
 * Registered on EVERY path that identifies a game, not just the one that
 * mounts. `blocked` and `error` used to return before this, and since the exit
 * event is the only thing that puts the state back to `watching`, a single
 * blocked launch left the UI reporting "overlay unavailable" until the payload
 * was reloaded — long after the cause was gone. */
static void watch_for_exit(int kq, pid_t pid) {
    struct kevent exit_event;
    EV_SET(&exit_event, (uintptr_t)pid, EVFILT_PROC, EV_ADD | EV_ENABLE | EV_CLEAR,
           NOTE_EXIT, 0, NULL);
    (void)kevent(kq, &exit_event, 1, NULL, 0, NULL);
}

/* ShadowMount+ runs and its config.ini turns game libraries off (fakelib_overlay_paths.h, #1018).
 * Only while it runs: a config left behind by one the player no longer uses says nothing. */
#define SMP_CONFIG "/data/shadowmount/config.ini"
static int smp_turned_fakelib_off(void) {
    if (proc_find_pid_by_name("shadowmountplus.elf") <= 0) return 0;
    FILE *f = fopen(SMP_CONFIG, "r");
    if (!f) return 0;
    char *text = malloc(64 * 1024 + 1);
    int off = 0;
    if (text) {
        size_t n = fread(text, 1, 64 * 1024, f);
        text[n] = '\0';
        off = fakelib_overlay_smp_fakelib_off(text);
        free(text);
    }
    fclose(f);
    return off;
}

/* The player's per-game switch (#1064): title ids whose fakelib the helper leaves alone, one per
 * line, written by the app ("Game libraries" on the game's page). A backport made for an older
 * firmware can carry libraries that break the game on a newer one: the #1064 backport on 13.60
 * started fine with nothing mounted and crashed loading its save (SIGSEGV) with its fakelib in
 * place, whether the helper or ShadowMount+ mounted it. An installed package's fakelib cannot be
 * renamed, so this switch is the way to keep it off. */
#define FAKELIB_OFF_LIST "/data/ps5upload/fakelib_off.txt"
/* Title ids whose libraries the player turned on for that game: used even where a default would
 * leave them alone (ShadowMount+ with game libraries off). Older helpers do not read it. */
#define FAKELIB_ON_LIST "/data/ps5upload/fakelib_on.txt"
/* The games the helper has seen start with a fakelib folder: the app offers the switch for these. */
#define FAKELIB_SEEN_LIST "/data/ps5upload/fakelib_seen.txt"
/* The games whose last run ended in a crash with their fakelib mounted by the helper, one
 * "<title id> # <unix seconds>" line each: the app suggests turning their libraries off. A later
 * run that does not end that way takes the line out, and so does the app when the player picks a
 * setting. Nothing is changed for the game because of it. */
#define FAKELIB_CRASH_LIST "/data/ps5upload/fakelib_crash.txt"
#define FAKELIB_LIST_MAX (16 * 1024)

/* The list at `path`, malloc'd and terminated (free it); NULL when it is missing or unreadable,
 * which names nobody. */
static char *list_read(const char *path) {
    FILE *f = fopen(path, "r");
    if (!f) return NULL;
    char *text = malloc(FAKELIB_LIST_MAX + 1);
    if (text) {
        size_t n = fread(text, 1, FAKELIB_LIST_MAX, f);
        text[n] = '\0';
    }
    fclose(f);
    return text;
}

/* 1 when `title_id` is on the list at `path`. */
static int list_has(const char *path, const char *title_id) {
    char *text = list_read(path);
    int on = fakelib_overlay_title_listed(text, title_id);
    free(text);
    return on;
}

/* The player's choice for this game (fakelib_overlay_paths.h). */
static int libs_choice(const char *title_id) {
    char *off = list_read(FAKELIB_OFF_LIST), *on = list_read(FAKELIB_ON_LIST);
    int choice = fakelib_overlay_choice(off, on, title_id);
    free(off);
    free(on);
    return choice;
}

/* Put the game's line in the crash list (`when` >= 0, the unix time of the crash) or take it out
 * (`when` < 0). Written whole through a temporary file, so a reader never sees half a list; a
 * list that would outgrow the cap is left as it is. */
static void crash_list_set(const char *title_id, long long when) {
    char *text = list_read(FAKELIB_CRASH_LIST);
    if (when < 0 && !fakelib_overlay_title_listed(text, title_id)) {
        free(text);
        return;
    }
    char *out = malloc(FAKELIB_LIST_MAX + 1);
    long n = out ? fakelib_overlay_list_without(text, title_id, out, FAKELIB_LIST_MAX + 1) : -1;
    free(text);
    if (n >= 0 && when >= 0) {
        if (n > 0 && out[n - 1] != '\n') out[n++] = '\n';
        int m = snprintf(out + n, (size_t)(FAKELIB_LIST_MAX + 1 - n), "%s # %lld\n", title_id, when);
        n = (m < 0 || m >= FAKELIB_LIST_MAX + 1 - n) ? -1 : n + m;
    }
    if (n >= 0) {
        char tmp[sizeof(FAKELIB_CRASH_LIST) + 8];
        snprintf(tmp, sizeof tmp, "%s.tmp", FAKELIB_CRASH_LIST);
        FILE *f = open_state_file(tmp);
        if (f) {
            size_t w = fwrite(out, 1, (size_t)n, f);
            if (fclose(f) == 0 && w == (size_t)n) (void)rename(tmp, FAKELIB_CRASH_LIST);
            else (void)unlink(tmp);
        }
    }
    free(out);
}

/* Add the game to the seen list once. Bounded: a list that has grown past the cap stays as is. */
static void note_seen(const char *title_id) {
    struct stat st;
    if (list_has(FAKELIB_SEEN_LIST, title_id)) return;
    if (stat(FAKELIB_SEEN_LIST, &st) == 0 && st.st_size >= FAKELIB_LIST_MAX - 16) return;
    int sfd = open(FAKELIB_SEEN_LIST, O_WRONLY | O_CREAT | O_APPEND, 0644);
    FILE *f = sfd < 0 ? NULL : fdopen(sfd, "a");
    if (!f && sfd >= 0) close(sfd);
    if (!f) return;
    fprintf(f, "%s\n", title_id);
    fclose(f);
}

/* The game started last, for the log lines when it starts and ends (#1064). A game that crashes
 * only while the helper runs is first asked "did the helper put the game's fakelib in place, and
 * how did the game end": stderr.log (the bug report's copy) now answers both. Only the overlay
 * thread touches it. */
static struct {
    pid_t pid;
    char title_id[10];
    uint64_t start_ms;
    int told; /* the line saying what the helper did about its libraries was written */
} g_game;

static uint64_t mono_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000u + (uint64_t)ts.tv_nsec / 1000000u;
}

/* Say once per game process what the helper did about its libraries. */
static void note_libraries(pid_t pid, const char *title_id, const char *what) {
    if (g_game.pid != pid || g_game.told) return;
    g_game.told = 1;
    fprintf(stderr, "[game] %s (pid %d): %s\n", title_id, (int)pid, what);
}

/* Hear this game's end with its exit status, like watch_for_exit, while still hearing its later
 * execs (a launch execs more than once) and following its children the way the SceSysCore watch
 * does: for a game whose libraries the helper leaves alone, so nothing else changes for it. */
static void watch_game_end(int kq, pid_t pid) {
    struct kevent exit_event;
    EV_SET(&exit_event, (uintptr_t)pid, EVFILT_PROC, EV_ADD | EV_ENABLE | EV_CLEAR,
           NOTE_EXIT | NOTE_EXEC | NOTE_FORK | NOTE_TRACK, 0, NULL);
    (void)kevent(kq, &exit_event, 1, NULL, 0, NULL);
}

/* The watched game ended: how, after how long, and whether its fakelib was in place. */
static void note_game_end(pid_t pid, long long status, int overlay_was_its) {
    char how[64];
    if (g_game.pid <= 0 || pid != g_game.pid) return;
    fakelib_overlay_exit_text(status, how, sizeof how);
    /* Remembered for the app's suggestion to turn them off; any other end clears it. */
    int crash_with_libs = overlay_was_its && fakelib_overlay_exit_is_crash(status);
    crash_list_set(g_game.title_id, crash_with_libs ? (long long)time(NULL) : -1);
    unsigned long long ran = (unsigned long long)(mono_ms() - g_game.start_ms);
    fprintf(stderr, "[game] %s (pid %d) ended after %llu.%llu s: %s; %s\n", g_game.title_id, (int)pid,
            ran / 1000u, (ran % 1000u) / 100u, how,
            overlay_was_its ? "its fakelib folder was mounted by the helper"
                            : "the helper had not mounted libraries for it");
    g_game.pid = 0;
}

static void handle_exec(int kq, pid_t pid) {
    app_info_t info;
    char title_id[10];
    memset(&info, 0, sizeof(info));
    if (sceKernelGetAppInfo(pid, &info) != 0 ||
        !app_info_title_id(&info, title_id, sizeof(title_id)) ||
        (strncmp(title_id, "PPSA", 4) != 0 && strncmp(title_id, "CUSA", 4) != 0)) return;

    if (g_game.pid != pid || strcmp(g_game.title_id, title_id) != 0) {
        g_game.pid = pid;
        snprintf(g_game.title_id, sizeof g_game.title_id, "%s", title_id);
        g_game.start_ms = mono_ms();
        g_game.told = 0;
        fprintf(stderr, "[game] %s started (pid %d, helper clock %llu ms)\n", title_id, (int)pid,
                (unsigned long long)g_game.start_ms);
    }

    char source[OVERLAY_PATH_MAX] = {0};
    char target[OVERLAY_PATH_MAX] = {0};
    for (int attempt = 0; attempt < 30 && !g_overlay.stop; attempt++) {
        if (resolve_paths(title_id, source, sizeof(source), target, sizeof(target))) break;
        usleep(100000);
    }
    if (!source[0] || !target[0]) {
        note_libraries(pid, title_id, "no fakelib folder; the helper leaves its libraries alone");
        watch_game_end(kq, pid);
        return;
    }
    int first_look = g_game.pid == pid && !g_game.told;
    if (first_look) note_seen(title_id);
    /* Our own overlay, seen again on a later exec of the same launch. The
     * libraries ARE mounted, so say so rather than crying foul. */
    if (overlay_is_ours(target)) {
        set_state("mounted", title_id, NULL);
        watch_for_exit(kq, pid);
        return;
    }
    /* The player's choice for this game in the app (#1064), said once per game process. */
    int choice = libs_choice(title_id);
    if (first_look)
        fprintf(stderr, "[fakelib] %s: game libraries: %s\n", title_id, fakelib_overlay_choice_text(choice));
    if (choice == FAKELIB_CHOICE_OFF) {
        if (first_look)
            fprintf(stderr, "[fakelib] %s: game libraries turned off for this game in PS5Upload (%s); "
                            "not mounting %s\n", title_id, FAKELIB_OFF_LIST, source);
        note_libraries(pid, title_id, "has a fakelib folder; not mounted by the helper (turned off for this game)");
        set_state("off", title_id, "turned off for this game");
        watch_for_exit(kq, pid);
        return;
    }
    /* Only these two are genuinely somebody else's. Naming which one is the
     * difference between "stop the other payload" and "reboot to clear a
     * stale mount", and the user cannot tell them apart from one message. */
    if (proc_find_pid_by_name("backpork.elf") > 0) {
        note_libraries(pid, title_id, "has a fakelib folder; not mounted by the helper (BackPork runs)");
        set_state("blocked", title_id, "external_backpork_running");
        watch_for_exit(kq, pid);
        return;
    }
    if (target_is_unionfs(target)) {
        note_libraries(pid, title_id,
                       "has a fakelib folder; not mounted by the helper (something else has its libraries mounted)");
        set_state("blocked", title_id, "foreign_unionfs_on_target");
        watch_for_exit(kq, pid);
        return;
    }
    /* The player turned game libraries off in ShadowMount+: leave them off (#1018), unless they
     * turned them on for this game in PS5Upload. Logged once per game process (a launch execs
     * more than once). */
    if (choice != FAKELIB_CHOICE_ON && smp_turned_fakelib_off()) {
        static pid_t told;
        if (told != pid) {
            fprintf(stderr, "[fakelib] %s: ShadowMount+ has game libraries (fakelib) turned off in %s; "
                            "not mounting %s\n", title_id, SMP_CONFIG, source);
            told = pid;
        }
        note_libraries(pid, title_id, "has a fakelib folder; not mounted by the helper (ShadowMount+ has them off)");
        set_state("blocked", title_id, "ShadowMount+ has game libraries (fakelib) turned off");
        watch_for_exit(kq, pid);
        return;
    }
    if (mount_overlay(source, target) != 0) {
        int err = errno;
        fprintf(stderr, "[fakelib] %s: mounting %s on %s failed (errno %d)\n", title_id, source, target, err);
        note_libraries(pid, title_id, "has a fakelib folder; the helper could not mount it");
        set_state("error", title_id, strerror(err));
        watch_for_exit(kq, pid);
        return;
    }
    /* Said in the log: a game that misbehaves only while the helper runs starts with these. */
    fprintf(stderr, "[fakelib] %s: mounted the game's %s over its system libraries (pid %d)\n", title_id,
            source, (int)pid);
    note_libraries(pid, title_id, "has a fakelib folder; mounted by the helper");
    pthread_mutex_lock(&g_overlay.mutex);
    snprintf(g_overlay.mounted_on, sizeof(g_overlay.mounted_on), "%s", target);
    g_overlay.mounted_pid = pid;
    pthread_mutex_unlock(&g_overlay.mutex);
    record_write(pid, title_id, target);
    set_state("mounted", title_id, NULL);
    watch_for_exit(kq, pid);
}

static void *overlay_main(void *unused) {
    /* Name this thread: the process listing shows a representative
     * thread that is not reliably main, so an unnamed worker makes the
     * whole process read as "payload.elf". See proc_identity.h. */
    proc_name_set_self(PS5UPLOAD2_PROC_NAME);
    (void)unused;
    int syscore = proc_find_pid_by_name("SceSysCore.elf");
    if (syscore <= 0) { set_state("error", NULL, "syscore_not_found"); return NULL; }
    int kq = kqueue();
    if (kq < 0) { set_state("error", NULL, "kqueue_failed"); return NULL; }
    struct kevent watch;
    EV_SET(&watch, (uintptr_t)syscore, EVFILT_PROC, EV_ADD | EV_ENABLE | EV_CLEAR,
           NOTE_FORK | NOTE_EXEC | NOTE_TRACK, 0, NULL);
    if (kevent(kq, &watch, 1, NULL, 0, NULL) != 0) {
        close(kq); set_state("error", NULL, "syscore_watch_failed"); return NULL;
    }
    set_state("watching", NULL, NULL);
    adopt_left_overlay(kq);
    pid_t child = -1;
    int kev_fails = 0;
    while (!g_overlay.stop) {
        struct kevent event;
        struct timespec timeout = { .tv_sec = 1, .tv_nsec = 0 };
        int n = kevent(kq, NULL, 0, &event, 1, &timeout);
        if (n < 0) {
            if (errno == EINTR) continue;
            /* One failure is not the end of the watch (a console going to rest fails calls for a while):
             * wait a second and ask again; give up only after a minute of nothing but failures. */
            if (kev_fails++ == 0) fprintf(stderr, "fakelib overlay: kevent failed (errno %d); retrying\n", errno);
            if (kev_fails >= 60) {
                fprintf(stderr, "fakelib overlay: kevent failed for a minute (errno %d); watch stopped\n", errno);
                set_state("error", NULL, "kevent_failed");
                break;
            }
            sleep(1);
            continue;
        }
        kev_fails = 0;
        if (n == 0) continue;
        if (event.fflags & NOTE_CHILD) child = (pid_t)event.ident;
        if ((event.fflags & NOTE_EXEC) && child > 0 && event.ident == (uintptr_t)child)
            handle_exec(kq, child);
        if ((event.fflags & NOTE_EXIT) && event.ident != (uintptr_t)syscore) {
            /* Only the game the overlay is for takes it down (a blocked launch's pid exits too). */
            pid_t mp;
            pthread_mutex_lock(&g_overlay.mutex);
            mp = g_overlay.mounted_pid;
            pthread_mutex_unlock(&g_overlay.mutex);
            note_game_end((pid_t)event.ident, (long long)event.data, mp > 0 && event.ident == (uintptr_t)mp);
            if (mp <= 0 || event.ident == (uintptr_t)mp) cleanup_mount();
            set_state("watching", NULL, NULL);
            child = -1;
        }
    }
    release_on_exit();
    close(kq);
    return NULL;
}

int fakelib_overlay_start(void) {
    if (g_overlay.started) return 0;
    g_overlay.stop = 0;
    /* Named size: the default is 64 KiB, and this thread stacks path buffers and walks mounts. */
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setstacksize(&attr, 256 * 1024);
    int rc = pthread_create(&g_overlay.thread, &attr, overlay_main, NULL);
    pthread_attr_destroy(&attr);
    if (rc != 0) {
        set_state("error", NULL, "thread_create_failed");
        return -1;
    }
    g_overlay.started = 1;
    return 0;
}

void fakelib_overlay_stop(void) {
    if (!g_overlay.started) return;
    g_overlay.stop = 1;
    pthread_join(g_overlay.thread, NULL);
    g_overlay.started = 0;
    set_state("idle", NULL, NULL);
}

int fakelib_overlay_status_json(char *buf, size_t cap) {
    pthread_mutex_lock(&g_overlay.mutex);
    int n = snprintf(buf, cap,
        "{\"state\":\"%s\",\"title_id\":\"%s\",\"error\":\"%s\"}",
        g_overlay.state, g_overlay.title_id, g_overlay.error);
    pthread_mutex_unlock(&g_overlay.mutex);
    return n;
}
