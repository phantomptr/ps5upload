/* Host proof for the power phase (power_phase.h): while the console goes to rest and until it has
 * settled after a wake, fan and kernel work hold off and the tailnet node has no sockets. */
#include "power_phase.h"

#include <stdio.h>
#include <string.h>

static int failures = 0;

static void check(int ok, const char *label) {
    printf("  %s %s\n", ok ? "PASS" : "FAIL", label);
    if (!ok) failures++;
}

/* One wake-watchdog poll (5 s): the clocks' movement, then the probe. Mirrors power_phase_poll. */
static void poll_once(pp_state *s, int64_t *now, int64_t real_el, int64_t mono_el, int ok, int err) {
    *now += mono_el;
    if (pp_clocks_say_frozen(real_el, mono_el)) pp_on_wake(s, *now);
    pp_on_probe(s, ok, err, *now);
}

static void fresh(void) {
    pp_state s;
    pp_init(&s);
    check(s.phase == PP_NORMAL && !pp_quiet(&s) && pp_net_usable(&s), "a fresh helper is settled and online");
    check(!pp_on_probe(&s, 1, 0, 5) && s.phase == PP_NORMAL, "healthy probes change nothing");
}

static void clocks(void) {
    check(!pp_clocks_say_frozen(5, 5), "an ordinary poll is not a wake");
    check(!pp_clocks_say_frozen(45, 45), "a thread throttled under a game (both clocks, under a minute) is not a wake");
    check(pp_clocks_say_frozen(411, 411), "FW 13.60 Pro, measured: both clocks moved 411 s over a rest");
    check(pp_clocks_say_frozen(5, 284), "FW 13.60 Pro, measured: monotonic moved 284 s, wall clock 5 s (reset on wake)");
    check(pp_clocks_say_frozen(3600, 5), "FW 13.60 rest: wall clock ahead, monotonic stopped");
    check(pp_clocks_say_frozen(20, 5), "a short rest (15 s gap) still counts");
    check(!pp_clocks_say_frozen(14, 5), "a few seconds of drift does not");
    check(!pp_clocks_say_frozen(-3600, 5), "a clock set back is not a wake");
}

/* The decision rules (pp_classify_clocks): clock pairs in, rest / clock change / nothing out. */
static void classify(void) {
    check(pp_classify_clocks(5, 5, 0) == PP_CLK_STEADY, "an ordinary poll: steady");
    check(pp_classify_clocks(14, 5, 1) == PP_CLK_STEADY, "9 s of drift, even while going down: steady");
    check(pp_classify_clocks(45, 45, 0) == PP_CLK_STEADY, "a throttled thread (both clocks, under a minute): steady");

    /* the monotonic clock is never set: it moving a minute is a freeze, whatever else came first */
    check(pp_classify_clocks(411, 411, 0) == PP_CLK_REST, "both clocks moved 411 s (measured on the Pro): rest");
    check(pp_classify_clocks(5, 284, 0) == PP_CLK_REST, "monotonic 284 s, wall reset on wake (measured): rest");
    check(pp_classify_clocks(-30, 3600, 0) == PP_CLK_REST, "monotonic jumped and the wall clock went back: rest");
    check(pp_classify_clocks(65, 58, 0) == PP_CLK_REST, "both clocks past a minute together: rest");

    /* wall clock ahead of a stopped monotonic clock: a rest after a sign of one, else unsure */
    check(pp_classify_clocks(3600, 5, 1) == PP_CLK_REST, "wall ran an hour ahead after a sign of rest: rest");
    check(pp_classify_clocks(3600, 5, 0) == PP_CLK_REST_UNSURE,
          "wall ran an hour ahead with no sign of rest: rest or a clock set forward (unsure)");
    check(pp_classify_clocks(7196, 5, 0) == PP_CLK_REST_UNSURE, "#289's +2 h clock sync step: unsure, never sure");
    check(pp_clk_is_wake(PP_CLK_REST_UNSURE), "unsure is handled as a wake (missing one is worse)");

    /* a clock set back is never a wake */
    check(pp_classify_clocks(-3600, 5, 0) == PP_CLK_WALL_SET, "clock set back an hour: a clock change");
    check(pp_classify_clocks(-3600, 5, 1) == PP_CLK_WALL_SET, "set back while going down: still a clock change");
    check(pp_classify_clocks(-6, 5, 0) == PP_CLK_WALL_SET, "set back 11 s: a clock change");
    check(!pp_clk_is_wake(PP_CLK_WALL_SET) && !pp_clk_is_wake(PP_CLK_STEADY), "neither is a wake");

    check(pp_rest_s(3600, 5) == 3600 && pp_rest_s(5, 284) == 284, "rest length: the clock that kept counting");
}

static void errnos(void) {
    check(pp_errno_means_down(PP_ERRNO_SONY_REST), "errno 163 means the network is going away");
    check(pp_errno_means_down(ENETDOWN) && pp_errno_means_down(ENETUNREACH), "ENETDOWN/ENETUNREACH too");
    check(!pp_errno_means_down(EMFILE) && !pp_errno_means_down(ENOBUFS) && !pp_errno_means_down(EINTR),
          "running out of descriptors or buffers is not a power transition");
}

/* Our own standby: quiet at once, through the freeze, and for a settle minute after the wake. */
static void standby_cycle(void) {
    pp_state s;
    int64_t now = 1000;
    pp_init(&s);
    check(pp_on_standby(&s, now) && s.phase == PP_GOING_DOWN, "standby request: going down");
    check(pp_quiet(&s) && !pp_net_usable(&s), "standby request: no fan/kernel work, tailnet paused");
    /* ~25 s of errno 163 before the freeze */
    for (int i = 0; i < 5; i++) poll_once(&s, &now, 5, 5, 0, PP_ERRNO_SONY_REST);
    check(s.phase == PP_GOING_DOWN && s.why == PP_WHY_STANDBY, "errno 163 while going down keeps it there");
    /* frozen for an hour; the first poll after the wake sees the gap; the network is not back yet */
    poll_once(&s, &now, 3600, 5, 0, PP_ERRNO_SONY_REST);
    check(s.phase == PP_WAKING && s.wakes == 1, "the clock gap marks the wake");
    check(pp_quiet(&s) && !pp_net_usable(&s), "just woke, network not back: everything held");
    poll_once(&s, &now, 5, 5, 1, 0);
    check(!pp_net_usable(&s), "one healthy probe is not enough for the tailnet");
    poll_once(&s, &now, 5, 5, 1, 0);
    check(pp_net_usable(&s) && pp_quiet(&s), "two healthy probes: tailnet back, fan/kernel still held");
    int polls = 0;
    while (s.phase != PP_NORMAL && polls < 100) {
        poll_once(&s, &now, 5, 5, 1, 0);
        polls++;
    }
    check(s.phase == PP_NORMAL, "settles");
    check(now - s.wake_s >= PP_SETTLE_S && now - s.wake_s < PP_SETTLE_S + 10,
          "fan/kernel work resumes about a minute of running time after the wake, not earlier");
}

/* The console goes to rest by itself (power button, auto rest): only the probe can tell. */
static void outside_standby(void) {
    pp_state s;
    int64_t now = 0;
    pp_init(&s);
    poll_once(&s, &now, 5, 5, 0, PP_ERRNO_SONY_REST);
    check(s.phase == PP_GOING_DOWN && s.why == PP_WHY_NET && !pp_net_usable(&s),
          "first errno 163 from the probe: going down, tailnet paused within one poll");
    poll_once(&s, &now, 7200, 5, 1, 0);
    check(s.phase == PP_WAKING, "frozen, then woken");
}

/* A blip that is not a rest: back to normal once the probe has been healthy for a while. */
static void blip(void) {
    pp_state s;
    int64_t now = 0;
    pp_init(&s);
    poll_once(&s, &now, 5, 5, 0, ENETDOWN);
    poll_once(&s, &now, 5, 5, 1, 0);
    poll_once(&s, &now, 5, 5, 1, 0);
    check(s.phase == PP_GOING_DOWN, "two healthy probes right after: still holding");
    for (int i = 0; i < 10 && s.phase != PP_NORMAL; i++) poll_once(&s, &now, 5, 5, 1, 0);
    check(s.phase == PP_NORMAL && now - s.down_s >= PP_NET_HOLD_S, "back to normal after the hold");
    /* a probe failing with a resource errno never counts */
    poll_once(&s, &now, 5, 5, 0, EMFILE);
    check(s.phase == PP_NORMAL, "EMFILE from the probe is not a transition");
}

/* #1184: a restart or power-off we asked for is as quiet as a rest, and not forever if ignored. */
static void restart_request(void) {
    pp_state s;
    int64_t now = 1000;
    pp_init(&s);
    check(pp_on_power_request(&s, PP_WHY_OFF, now) && s.phase == PP_GOING_DOWN, "restart request: going down");
    check(pp_quiet(&s) && !pp_net_usable(&s), "restart request: no background work");
    check(!strcmp(pp_why_name(s.why), "restart_or_power_off_request"), "restart request: named in the log");
    for (; now < 1000 + PP_STANDBY_HOLD_S - 5; now += 5) pp_on_probe(&s, 1, 0, now);
    check(pp_quiet(&s), "restart request: still quiet while the console goes down");
    for (; now < 1000 + PP_STANDBY_HOLD_S + 10; now += 5) pp_on_probe(&s, 1, 0, now);
    check(s.phase == PP_NORMAL, "a restart the console ignored: normal again");
}

/* power.control standby that the console ignored: not quiet forever. */
static void ignored_standby(void) {
    pp_state s;
    int64_t now = 0;
    pp_init(&s);
    pp_on_standby(&s, now);
    for (int i = 0; i < 30; i++) poll_once(&s, &now, 5, 5, 1, 0);
    check(s.phase == PP_GOING_DOWN, "two and a half minutes on: still holding (rest can take ~1.5 min)");
    for (int i = 0; i < 10; i++) poll_once(&s, &now, 5, 5, 1, 0);
    check(s.phase == PP_NORMAL, "after the standby hold: normal again");
}

/* Maintenance wakes in rest: the console wakes, works a little and goes back down, again and again. */
static void dark_wakes(void) {
    pp_state s;
    int64_t now = 0;
    pp_init(&s);
    pp_on_standby(&s, now);
    for (int cycle = 0; cycle < 50; cycle++) {
        poll_once(&s, &now, 1800, 5, 1, 0);                      /* woke */
        poll_once(&s, &now, 5, 5, 1, 0);                         /* network back: tailnet back */
        poll_once(&s, &now, 5, 5, 0, PP_ERRNO_SONY_REST);        /* going down again */
        if (!pp_quiet(&s) || pp_net_usable(&s)) break;
    }
    check(pp_quiet(&s) && !pp_net_usable(&s), "a wake that goes straight back down never reaches fan/kernel work");
    check(s.wakes == 50, "every wake counted");
}

/* The tailnet core closed its sockets by itself (errno 163 on one of them, or control connections
 * failing back to back): the earliest signal of a rest the console starts on its own. */
static int64_t hold_until_normal(pp_state *s, int64_t *now) {
    int64_t start = *now;
    for (int i = 0; i < 400 && s->phase != PP_NORMAL; i++) poll_once(s, now, 5, 5, 1, 0);
    return *now - start;
}

static void tailnet_closed_itself(void) {
    pp_state s;
    int64_t now = 1000;
    pp_init(&s);
    check(pp_on_tailnet_down(&s, now) && s.phase == PP_GOING_DOWN && s.why == PP_WHY_TAILNET,
          "the core closed its sockets: going down");
    check(pp_quiet(&s) && !pp_net_usable(&s), "fan/kernel work held, tailnet kept paused");
    /* the console froze right after: the next poll sees the wake */
    poll_once(&s, &now, 900, 5, 1, 0);
    check(s.phase == PP_WAKING, "then frozen and woken: waking (the core stays closed until it settles)");
    poll_once(&s, &now, 5, 5, 1, 0);
    check(pp_net_usable(&s), "two healthy probes after the wake: tailnet back");

    /* a false alarm (no rest followed): back after the hold, each one in a row waits twice as long */
    pp_init(&s);
    now = 5000;
    int64_t want[] = {30, 60, 120, 240, 480, 480};
    for (int k = 0; k < 6; k++) {
        pp_on_tailnet_down(&s, now);
        check(pp_tailnet_hold_s(&s) == want[k], k == 0   ? "first false alarm: 30 s hold"
                                                : k < 4  ? "in a row: the hold doubles"
                                                         : "capped at 8 minutes");
        poll_once(&s, &now, 5, 5, 1, 0);
        check(!pp_net_usable(&s), "still closed right after");
        int64_t took = hold_until_normal(&s, &now);
        check(s.phase == PP_NORMAL && took + 5 >= want[k] && took <= want[k] + 10, "normal again after the hold, not earlier");
    }
    /* quiet for the window: the next one is a first one again */
    now += PP_TAILNET_WINDOW_S;
    pp_on_tailnet_down(&s, now);
    check(s.tn_downs == 1 && pp_tailnet_hold_s(&s) == PP_NET_HOLD_S, "after a quiet quarter hour: 30 s again");

    /* our standby request already running: the core's signal keeps the standby hold */
    pp_init(&s);
    now = 0;
    pp_on_standby(&s, now);
    check(!pp_on_tailnet_down(&s, 10) && s.why == PP_WHY_STANDBY && s.down_s == 10,
          "during our standby: same episode, the hold counts from the latest signal");
}

/* Measured on the Phat (12.4.1, 2026-11-09): the console woke in the background, the tailnet came
 * back, and the console rested again seconds later without the probe ever failing. */
static void background_wake_then_rest(void) {
    pp_state s;
    int64_t now = 0;
    pp_init(&s);
    pp_on_standby(&s, now);
    poll_once(&s, &now, 3600, 5, 1, 0); /* background wake */
    poll_once(&s, &now, 5, 5, 1, 0);
    check(s.phase == PP_WAKING && pp_net_usable(&s), "woke in the background: tailnet resumed");
    now += 3;
    check(pp_on_tailnet_down(&s, now) && s.phase == PP_GOING_DOWN, "its control connections fail: going down again");
    check(!pp_net_usable(&s), "tailnet closed and kept paused");
    int64_t wake_s = s.wake_s;
    hold_until_normal(&s, &now);
    check(now - wake_s >= PP_SETTLE_S && now - s.down_s >= PP_NET_HOLD_S,
          "no rest came: normal only after both the hold and the wake's settle minute");
    /* or the rest came: frozen and woken again */
    pp_on_tailnet_down(&s, now);
    poll_once(&s, &now, 1800, 5, 0, PP_ERRNO_SONY_REST);
    check(s.phase == PP_WAKING && !pp_net_usable(&s), "the rest came: waking, network not back yet");
}

int main(void) {
    printf("power_phase_selftest\n");
    fresh();
    clocks();
    classify();
    errnos();
    standby_cycle();
    outside_standby();
    blip();
    ignored_standby();
    restart_request();
    dark_wakes();
    tailnet_closed_itself();
    background_wake_then_rest();
    printf("power_phase_selftest: %s\n", failures ? "FAILED" : "ok");
    return failures ? 1 : 0;
}
