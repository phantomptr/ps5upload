/* power_phase.c itself on the host: the loopback probe is healthy on a working machine, our standby
 * request pauses the tailnet node at once, a clock gap is a wake, the node comes back once the
 * network is, and the fan/kernel hold lasts the settle minute. The node and the fan are stubs that
 * record what they were asked. Every [power] line goes to stderr; the last part (#1454) gives the helper
 * a real stderr.log, power.log (POWER_LOG_PATH, set by the Makefile) and list of ended connections, and
 * looks at the files themselves while the phase moves. */
#include "power_phase.h"
#include "sys_time.h"
#include "ava1_ends.h"
#include "rest_log.h"

#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

pthread_mutex_t sony_api_lock = PTHREAD_MUTEX_INITIALIZER;
pthread_mutex_t kernel_rw_lock = PTHREAD_MUTEX_INITIALIZER;

/* The probe's socket: fails the way every socket call does while the PS5 goes to rest, when asked to. */
static int g_socket_err;
int socket(int domain, int type, int proto) {
    if (g_socket_err) {
        errno = g_socket_err;
        return -1;
    }
    return (int)syscall(SYS_socket, domain, type, proto);
}

static int g_paused, g_pause_calls;
int tailnet_node_set_paused(int paused) {
    g_pause_calls++;
    g_paused = paused;
    return 0;
}
const char *tailnet_node_brief(void) { return g_paused ? "on,paused" : "on"; }
static int g_down_pending;
int tailnet_node_take_down(int *err, char *what, size_t cap) {
    if (!g_down_pending) return 0;
    g_down_pending = 0;
    *err = 163;
    snprintf(what, cap, "network going away (errno 163 on udp receive)");
    return 1;
}
int hw_fan_pinned_threshold(void) { return 0; }
/* The USB adapter watcher (usbnet.h) follows the same signal. */
static int g_usb_paused;
void usbnet_set_paused(int paused) { g_usb_paused = paused; }

/* The clocks power_phase_quiet() looks at between two polls (sys_time.h). */
static long g_real = 1000000, g_mono = 5000;
static int64_t g_step;
static int g_clock_busy;
int sys_time_clocks_peek(struct timespec *real, struct timespec *mono, int64_t *own_step_s) {
    if (g_clock_busy) return -1;
    memset(real, 0, sizeof *real);
    memset(mono, 0, sizeof *mono);
    real->tv_sec = g_real;
    mono->tv_sec = g_mono;
    *own_step_s = g_step;
    return 0;
}

/* The system's two flags (pp_flags_awake). */
static uint64_t g_flag_info = 1000, g_flag_status;
static int g_flags_ok = 1;
int64_t g_test_announced_max_s = PP_ANNOUNCED_MAX_S;
int pp_read_flags(uint64_t *info, uint64_t *status) {
    *info = g_flag_info;
    *status = g_flag_status;
    return g_flags_ok;
}

/* The console journal (console_events.h): the last event, for the power.woke checks. */
static char g_ev_kind[32], g_ev_data[128];
static int g_ev_count;
void cev_emit(const char *kind, const char *data) {
    snprintf(g_ev_kind, sizeof g_ev_kind, "%s", kind);
    snprintf(g_ev_data, sizeof g_ev_data, "%s", data ? data : "");
    g_ev_count++;
}

/* The device list's saves (mesh.h): told to wait and to go on with the log. */
static int g_mesh_held;
void mesh_hold_saves(int on) { g_mesh_held = on; }

static int failures;
static void check(int ok, const char *label) {
    printf("  %s %s\n", ok ? "PASS" : "FAIL", label);
    if (!ok) failures++;
}

#define LOG_PATH POWER_LOG_PATH ".stderr"
#define ENDS_PATH POWER_LOG_PATH ".ends"
static char g_text[256 * 1024];
static const char *slurp(const char *path) {
    int fd = open(path, O_RDONLY);
    ssize_t n = fd < 0 ? 0 : read(fd, g_text, sizeof g_text - 1);
    if (fd >= 0) close(fd);
    g_text[n > 0 ? n : 0] = '\0';
    return g_text;
}

/* What the helper's files on the drive look like: any write, append or replace changes it. */
typedef struct { long long v[9]; } disk_t;
static disk_t disk(void) {
    static const char *const p[3] = {LOG_PATH, POWER_LOG_PATH, ENDS_PATH};
    disk_t d;
    struct stat st;
    memset(&d, 0, sizeof d);
    for (int i = 0; i < 3; i++) {
        if (stat(p[i], &st) != 0) continue;
        d.v[3 * i] = (long long)st.st_ino;
        d.v[3 * i + 1] = (long long)st.st_size;
#ifdef __APPLE__
        d.v[3 * i + 2] = (long long)st.st_mtimespec.tv_sec * 1000000000LL + st.st_mtimespec.tv_nsec;
#else
        d.v[3 * i + 2] = (long long)st.st_mtim.tv_sec * 1000000000LL + st.st_mtim.tv_nsec;
#endif
    }
    return d;
}
static int untouched(const disk_t *was) {
    disk_t now = disk();
    return memcmp(was, &now, sizeof now) == 0;
}
static int before(const char *a, const char *b) {
    const char *x = strstr(g_text, a), *y = strstr(g_text, b);
    return x && y && x < y;
}
/* What any thread of the helper may do at any time. */
static void busy(const char *what) {
    fprintf(stderr, "%s\n", what);
    printf("%s, stdout\n", what);
    ava1_ends_add(what);
}

static void drive_check(void) {
    int out = dup(STDOUT_FILENO), err = dup(STDERR_FILENO), fd;
    int r[48], k = 0;
    disk_t was;
    fflush(stdout);
    setvbuf(stdout, NULL, _IONBF, 0);
    unlink(LOG_PATH), unlink(POWER_LOG_PATH), unlink(ENDS_PATH);
    power_phase_assume_wake(0);
    fd = open(LOG_PATH, O_WRONLY | O_CREAT | O_APPEND, 0644);
    dup2(fd, STDOUT_FILENO), dup2(fd, STDERR_FILENO), close(fd);
    r[k++] = rest_log_init() == 0;
    ava1_ends_open(ENDS_PATH);

    was = disk();
    busy("in use");
    r[k++] = !untouched(&was) && strstr(slurp(LOG_PATH), "in use, stdout\n") && strstr(slurp(ENDS_PATH), "in use");

    /* A rest from the console's own menu: the poll notices, and through the freeze, the wake and the
     * settle time nothing is written. */
    was = disk();
    g_down_pending = 1;
    r[k++] = power_phase_poll(5, 5) == PP_GOING_DOWN && untouched(&was);
    busy("going down");
    power_phase_poll(5, 5);
    r[k++] = untouched(&was) && g_mesh_held;
    busy("just awake, no poll yet");
    r[k++] = untouched(&was);
    power_phase_poll(1800, 5);
    busy("settling");
    power_phase_poll(5, 5);
    r[k++] = untouched(&was) && power_phase_current() == PP_WAKING;
    power_phase_assume_wake(0); /* settled, without the minute */
    slurp(LOG_PATH);
    r[k++] = before("in use", "tailnet closed its sockets by itself") && before("sockets by itself", "going down\n") &&
             before("going down\n", "just awake") && before("just awake", "woke from rest after 1800s") &&
             before("woke from rest", "settling\n") && before("settling, stdout", "kept in memory for") &&
             strstr(g_text, "; 0 lines did not fit\n") != NULL;
    slurp(POWER_LOG_PATH);
    r[k++] = before("tailnet closed its sockets by itself", "woke from rest after 1800s") && !strstr(g_text, "going down\n");
    r[k++] = strstr(slurp(ENDS_PATH), "settling") != NULL && !g_mesh_held;
    was = disk();
    busy("in use again");
    r[k++] = !untouched(&was) && strstr(slurp(LOG_PATH), "in use again\n") != NULL;

    /* A connection ends, and the next poll is seconds away. The network is there: an ordinary end. */
    was = disk();
    power_phase_connection_lost();
    busy("somebody left");
    r[k++] = !untouched(&was);
    /* Out of descriptors is not a rest either. */
    was = disk();
    g_socket_err = EMFILE;
    power_phase_connection_lost();
    busy("somebody left again");
    r[k++] = !untouched(&was);
    /* A rest from the PS5's own menu: this is the first thing the helper sees of it. */
    was = disk();
    g_socket_err = PP_ERRNO_SONY_REST;
    power_phase_connection_lost();
    busy("the rest cut it");
    r[k++] = untouched(&was) && power_phase_current() == PP_NORMAL;
    r[k++] = power_phase_poll(5, 5) == PP_GOING_DOWN && untouched(&was);
    g_socket_err = 0;
    power_phase_assume_wake(0);
    slurp(LOG_PATH);
    r[k++] = before("somebody left again", "the rest cut it");

    /* The system announces a rest: its line is the last one on the drive, though the network is still
     * there, the phase is NORMAL and polls go by. */
    power_phase_look();
    g_flag_status = 0x200000;
    power_phase_look();
    r[k++] = strstr(slurp(LOG_PATH), "the PS5 says it is going down (info 1000, status 0x200000)\n") != NULL;
    was = disk();
    busy("listener rebound on the way down");
    power_phase_connection_lost();
    power_phase_poll(5, 5);
    g_flag_info = 300;
    power_phase_look();
    power_phase_poll(5, 5);
    r[k++] = untouched(&was) && power_phase_quiet() && power_phase_current() == PP_NORMAL;
    /* The wake: the flags are back at once, the hold lasts until the console has settled. */
    g_flag_info = 1000, g_flag_status = 0;
    power_phase_poll(1800, 5);
    power_phase_look();
    power_phase_poll(5, 5);
    r[k++] = untouched(&was) && power_phase_current() == PP_WAKING;
    power_phase_assume_wake(0);
    r[k++] = strstr(slurp(LOG_PATH), "listener rebound on the way down\n") != NULL && !power_phase_quiet();
    /* A rest that was called off: the next poll writes the lines. Unreadable flags change nothing. */
    g_flag_info = 500;
    power_phase_look();
    was = disk();
    g_flag_info = 1000, g_flags_ok = 0;
    power_phase_look();
    power_phase_poll(5, 5);
    busy("called off");
    r[k++] = untouched(&was);
    g_flags_ok = 1;
    power_phase_look();
    power_phase_poll(5, 5);
    r[k++] = strstr(slurp(LOG_PATH), "called off\n") != NULL && !power_phase_quiet();
    /* Flags that stick, or can no longer be read: the hold ends, and none begins before "awake". */
    for (g_flags_ok = 1; g_flags_ok >= 0; g_flags_ok--) {
        int readable = g_flags_ok;
        g_flags_ok = 1, g_flag_info = 1000;
        power_phase_look();
        g_flag_info = 500;
        power_phase_look();
        g_flags_ok = readable;
        g_test_announced_max_s = 0;
        power_phase_look();
        g_test_announced_max_s = PP_ANNOUNCED_MAX_S;
        power_phase_poll(5, 5);
        was = disk();
        power_phase_look();
        busy(readable ? "stuck" : "unreadable");
        r[k++] = !untouched(&was) && !power_phase_quiet();
    }
    g_flags_ok = 1, g_flag_info = 1000;
    power_phase_look();
    /* Three false alarms in a row (one above was called off, two ran out): not listened to any more. */
    power_phase_poll(5, 5);
    g_flag_info = 500;
    power_phase_look();
    was = disk();
    busy("not listened to");
    r[k++] = !untouched(&was) && !power_phase_quiet();
    /* A real wake starts afresh. */
    g_flag_info = 1000;
    power_phase_look();
    power_phase_poll(1800, 5);
    power_phase_assume_wake(0);
    power_phase_look();
    g_flag_info = 500;
    power_phase_look();
    was = disk();
    busy("listened to again");
    r[k++] = untouched(&was) && power_phase_quiet();
    g_flag_info = 1000;
    power_phase_look();
    power_phase_poll(5, 5);

    /* A rest nothing announced: the phase says NORMAL and the poll is seconds away. */
    power_phase_note_clocks(g_real, g_mono);
    g_real += 1, g_mono += 1;
    was = disk();
    power_phase_look();
    busy("an ordinary second");
    r[k++] = !untouched(&was);
    g_real += 3600;
    was = disk();
    power_phase_look();
    busy("awake, nobody noticed");
    r[k++] = untouched(&was) && power_phase_current() == PP_NORMAL;
    power_phase_poll(3600, 5);
    r[k++] = untouched(&was) && power_phase_current() == PP_WAKING;
    power_phase_note_clocks(g_real, g_mono);
    power_phase_assume_wake(0);
    r[k++] = strstr(slurp(LOG_PATH), "awake, nobody noticed\n") != NULL;
    /* ... and when the poll finds that it was no rest, the log goes on by itself. */
    g_real += 3600;
    power_phase_look();
    power_phase_poll(5, 5);
    power_phase_note_clocks(g_real, g_mono);
    was = disk();
    busy("no rest after all");
    r[k++] = !untouched(&was);

    /* Our own requests: the line is on the drive before the system is asked, then quiet. */
    power_phase_note_standby();
    r[k++] = strstr(slurp(POWER_LOG_PATH), "standby requested by this helper") != NULL;
    was = disk();
    busy("after the standby request");
    power_phase_poll(5, 5);
    r[k++] = untouched(&was);
    power_phase_note_off();
    r[k++] = strstr(slurp(LOG_PATH), "after the standby request\n") && strstr(slurp(POWER_LOG_PATH), "power-off requested by");
    was = disk();
    busy("after the power-off request");
    r[k++] = untouched(&was);

    /* A newer helper takes over: everything is written, and nothing is held any more. */
    power_phase_exiting();
    r[k++] = strstr(slurp(LOG_PATH), "after the power-off request\n") != NULL;
    power_phase_poll(5, 5);
    was = disk();
    busy("leaving");
    r[k++] = !untouched(&was) && power_phase_current() == PP_GOING_DOWN;

    dup2(out, STDOUT_FILENO), dup2(err, STDERR_FILENO), close(out), close(err);
    unlink(LOG_PATH), unlink(POWER_LOG_PATH), unlink(ENDS_PATH);
    static const char *const what[] = {
        "a real log file, with a pipe beside it", "in use: every line goes straight to the drive",
        "a sign of rest: not even the line that says so is written", "going down: nothing is written, whoever prints",
        "awake before any poll: nothing", "through the settle time: nothing",
        "settled: every line is there, in order, with none lost", "power.log has its lines too, and only those",
        "so has the list of ended connections; the device list may be saved", "and lines go straight to the drive again",
        "a connection that ends with the network there: written", "or with no descriptor free",
        "one cut by a rest: held before any poll", "and the poll that says so writes nothing",
        "its line comes out once settled",
        "the system announces a rest: that line is still written", "and nothing after it, with the network up and the phase normal",
        "the flags say awake: held until the console has settled", "then the lines come out",
        "unreadable flags do not end the hold", "a rest that was called off: the next poll writes the lines",
        "flags that stick: the hold ends, and none begins again", "flags that can no longer be read: the same",
         "three false alarms in a row: the flags are not listened to", "a real wake: listened to again",
        "an ordinary second between two polls: not a wake", "a rest nobody announced: a look at the clocks holds the writes",
        "the poll that says so writes nothing either", "its lines come out once settled",
        "no rest after all: nothing stays held", "our standby request is on the drive before the console is asked",
        "and nothing after it", "a power-off request writes what was held, and itself", "and nothing after it",
        "leaving: what was held is written", "and nothing is held again"};
    for (int i = 0; i < k; i++) check(r[i], what[i]);
    check(k == (int)(sizeof what / sizeof what[0]), "every check has its name");
}

int main(void) {
    printf("power_phase_live_selftest\n");
    check(power_phase_poll(5, 5) == PP_NORMAL && !power_phase_quiet(), "a working machine: the probe is healthy");
    check(!g_paused, "tailnet left running");

    /* Between two polls, while the phase still says NORMAL. */
    g_real += 7200;
    check(!power_phase_quiet(), "no poll yet: the phase alone decides");
    power_phase_note_clocks(g_real, g_mono);
    check(!power_phase_quiet(), "right after a poll: not quiet");
    g_real += 5, g_mono += 5;
    check(!power_phase_quiet(), "five ordinary seconds: not quiet");
    g_real += 3600;
    check(power_phase_current() == PP_NORMAL && power_phase_quiet(), "woke, the poll has not run yet: quiet already");
    g_real += 59, g_mono += 59;
    check(power_phase_quiet(), "no poll for most of a minute: still quiet");
    g_real += 1, g_mono += 1;
    check(!power_phase_quiet(), "no poll for the whole settle time (its thread is stuck): the phase decides again");
    power_phase_note_clocks(g_real, g_mono);
    check(!power_phase_quiet(), "the next poll starts over");
    g_mono += 300, g_real += 5;
    check(power_phase_quiet(), "the monotonic clock ran on in rest: quiet");
    power_phase_note_clocks(g_real, g_mono);
    g_real -= 3600;
    check(!power_phase_quiet(), "the clock set back: not a wake");
    power_phase_note_clocks(g_real, g_mono);
    g_real += 5000, g_step = 5000;
    check(!power_phase_quiet(), "this helper set the clock ahead: not a wake");
    g_step = 0;
    check(power_phase_quiet(), "the same step made by nobody we know: a wake, as the poll itself would say");
    g_clock_busy = 1;
    check(!power_phase_quiet(), "a clock set is running: never waited for");
    g_clock_busy = 0;
    power_phase_note_clocks(g_real, g_mono);
    g_real += 30, g_mono += 30;
    check(!power_phase_quiet(), "a throttled poll: not a wake");
    power_phase_note_clocks(g_real, g_mono);

    /* A start beside a deaf helper: the settle minute, with the network usable and no wake counted. */
    power_phase_assume_wake(1);
    check(power_phase_current() == PP_WAKING && power_phase_quiet(), "assumed wake: background work waits");
    check(power_phase_wakes() == 0 && g_ev_count == 0, "assumed wake: not counted, no event");
    check(power_phase_poll(5, 5) == PP_WAKING && !g_paused, "assumed wake: the tailnet is not paused");
    power_phase_assume_wake(0);
    check(power_phase_current() == PP_NORMAL && !power_phase_quiet(), "taken back: work at once");

    check(!power_phase_falling_asleep(), "nothing asked: work is taken on");
    power_phase_note_off();
    check(power_phase_current() == PP_GOING_DOWN && power_phase_quiet(), "restart request: going down");
    check(power_phase_falling_asleep(), "restart request: nothing new is taken on");
    power_phase_rest_refused();
    check(!power_phase_falling_asleep(), "the console said no: work again");
    power_phase_note_standby();
    check(power_phase_falling_asleep(), "standby request: nothing new is taken on");
    g_real += 3600;
    check(!power_phase_falling_asleep(), "woke, the poll has not run yet: work again");
    g_real -= 3600;
    check(power_phase_falling_asleep(), "still going down");
    check(power_phase_current() == PP_GOING_DOWN && power_phase_quiet(), "standby request: going down");
    check(g_paused, "standby request: tailnet paused at once");
    check(g_usb_paused, "standby request: the USB adapter daemon stopped at once");

    /* the sony lock held across the standby call shows in the transition line (by eye) */
    check(power_phase_wakes() == 0 && g_ev_count == 0, "no wake yet, no event");
    pthread_mutex_lock(&sony_api_lock);
    check(power_phase_poll(3600, 5) == PP_WAKING, "an hour of wall clock over 5 s of monotonic: woke");
    pthread_mutex_unlock(&sony_api_lock);
    check(power_phase_wakes() == 1, "the wake count moved (listeners rebind on it)");
    check(g_ev_count == 1 && strcmp(g_ev_kind, "power.woke") == 0 &&
              strcmp(g_ev_data, "\"rest_s\":3600,\"sure\":true,\"wakes\":1") == 0,
          "power.woke for the engine: rest 3600 s, sure (our standby request came first)");
    check(g_paused, "one healthy probe after the wake: tailnet still paused");
    power_phase_poll(5, 5);
    check(!g_paused && power_phase_quiet(), "two healthy probes: tailnet back, fan/kernel work still held");
    check(!g_usb_paused, "two healthy probes: the USB adapter may start again (it also waits for the settle minute)");

    /* the settle minute runs on the monotonic clock: wait it out for real would take a minute, so
     * check only that a poll right away keeps holding */
    check(power_phase_poll(5, 5) == PP_WAKING, "inside the settle minute: still waking");

    /* a throttled thread (both clocks overran, under a minute) is not a wake; past a minute both
     * clocks moving is a rest on FW 13.60 (measured), see pp_clocks_say_frozen */
    int calls = g_pause_calls;
    power_phase_poll(45, 45);
    check(g_pause_calls >= calls && !g_paused, "a throttled poll does not pause the tailnet");

    /* the tailnet core closed its sockets by itself (a rest the console started on its own): the next
     * poll is going down and keeps the node paused; a freeze after it is a wake as usual */
    g_down_pending = 1;
    check(power_phase_poll(5, 5) == PP_GOING_DOWN && g_paused, "the core closed itself: going down, node kept paused");
    check(!g_down_pending, "the signal is taken once");
    check(power_phase_poll(5, 5) == PP_GOING_DOWN && g_paused, "healthy probes inside the hold: still paused");
    g_down_pending = 1;
    check(power_phase_poll(1800, 5) == PP_WAKING && g_paused, "closed, then frozen: woke, paused until the network is back");

    check(power_phase_wakes() == 2 && strstr(g_ev_data, "\"rest_s\":1800,\"sure\":true") != NULL,
          "the core closing itself on the same poll is the sign of rest: sure");

    /* a clock set back while the helper runs: logged, never a wake, no event */
    int evs = g_ev_count;
    unsigned wakes = power_phase_wakes();
    power_phase_poll(-3600, 5);
    check(power_phase_wakes() == wakes && g_ev_count == evs, "a clock set back: no wake, no event");

    /* One wake whose clocks jump one after the other (Fat, 13.60, 2026-12-23): counted once. */
    evs = g_ev_count;
    wakes = power_phase_wakes();
    power_phase_poll(5, 167);
    check(power_phase_wakes() == wakes + 1 && g_ev_count == evs + 1, "the monotonic clock shows the rest: a wake");
    power_phase_poll(171, 8);
    check(power_phase_wakes() == wakes + 1 && g_ev_count == evs + 1, "the wall clock catches up: the same wake");
    power_phase_poll(171, 8);
    check(power_phase_wakes() == wakes + 2, "the same step once more is a rest of its own: missing one is worse");
    power_phase_poll(5, 167);
    power_phase_poll(900, 5);
    check(power_phase_wakes() == wakes + 4, "a rest of another length right after is counted");

    drive_check();

    printf("power_phase_live_selftest: %s\n", failures ? "FAILED" : "ok");
    return failures ? 1 : 0;
}
