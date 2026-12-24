/* power_phase.c itself on the host: the loopback probe is healthy on a working machine, our standby
 * request pauses the tailnet node at once, a clock gap is a wake, the node comes back once the
 * network is, and the fan/kernel hold lasts the settle minute. The node and the fan are stubs that
 * record what they were asked. Every [power] line goes to stderr; /data does not exist here, so
 * power.log and the stderr.log rotation are skipped. */
#include "power_phase.h"
#include "sys_time.h"

#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

pthread_mutex_t sony_api_lock = PTHREAD_MUTEX_INITIALIZER;
pthread_mutex_t kernel_rw_lock = PTHREAD_MUTEX_INITIALIZER;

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

/* The console journal (console_events.h): the last event, for the power.woke checks. */
static char g_ev_kind[32], g_ev_data[128];
static int g_ev_count;
void cev_emit(const char *kind, const char *data) {
    snprintf(g_ev_kind, sizeof g_ev_kind, "%s", kind);
    snprintf(g_ev_data, sizeof g_ev_data, "%s", data ? data : "");
    g_ev_count++;
}

static int failures;
static void check(int ok, const char *label) {
    printf("  %s %s\n", ok ? "PASS" : "FAIL", label);
    if (!ok) failures++;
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

    printf("power_phase_live_selftest: %s\n", failures ? "FAILED" : "ok");
    return failures ? 1 : 0;
}
