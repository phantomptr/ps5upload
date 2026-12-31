#ifndef PS5UPLOAD2_POWER_PHASE_H
#define PS5UPLOAD2_POWER_PHASE_H

/*
 * Where the console is in a rest/wake cycle, as the helper can tell from inside.
 *
 * Measured on FW 13.60: the helper process survives rest frozen. For the ~25 s (Phat: ~80 s) before
 * it freezes, socket calls fail with errno 163 (Sony's own, beyond FreeBSD's ELAST); in rest the
 * monotonic clock stops; on wake the wall clock jumps ahead of it. Nothing tells a process "the
 * console is going to rest" or "it just woke", so this module infers it:
 *
 *   NORMAL      nothing going on.
 *   GOING_DOWN  our own standby request (power.control), the tailnet core closing its sockets by
 *               itself (a socket of its failed with errno 163 or another "network going away" errno,
 *               or its control connections failed back to back: tailnet_node_take_down), or a
 *               loopback socket probe failing the way it does while the console goes to rest. Left
 *               without a wake only after the probe has been healthy again for a while (the request
 *               was ignored, or it was a blip).
 *   WAKING      the clocks jumped apart (the process was frozen). Stays until the network probe is
 *               healthy and a minute of running time has passed.
 *
 * What it is for: anything that is not needed to answer the user and that touches hardware or the
 * kernel (the fan re-apply, the wake watchdog's ucred look and re-elevation) waits while the phase
 * is not NORMAL, and the tailnet node stays paused (no sockets) while the network is not usable. The
 * helper's own writes to the internal drive wait too, its log first of all (rest_log.h, #1454).
 * Nothing here ever does a kernel or hardware call by itself.
 *
 * Why no system suspend notification: the SDK's stubs export sceSystemServiceEnableSuspendNotification
 * / DeclareReadyForSuspend, sceLncUtil*SuspendNotification, sceSystemServiceReceiveEvent and
 * sceSysCoreReceiveEvent, but there is no header for any of them, they are meant for a registered
 * application or daemon (an ELF-loader payload is neither), and the suspend notification expects a
 * DeclareReadyForSuspend answer: a payload that registers and then answers late or never could stall
 * or break the console's own suspend, the very thing this module exists to stay out of. None has
 * been tried on hardware. sceKernelIsMainOnStandbyMode (libkernel_sys) is a query with an unknown
 * prototype and unknown meaning during the going-down window. So the signals stay our own: our
 * standby request, the tailnet core closing its sockets on the first socket error that says the
 * network is going away, and the loopback probe.
 *
 * The decisions are pure (static inline below) so the host self-test runs them; power_phase.c
 * keeps the one live state, runs the probe, and logs each transition with both clocks.
 */

#include <errno.h>
#include <stdint.h>

enum {
    PP_NORMAL = 0,
    PP_GOING_DOWN = 1,
    PP_WAKING = 2,
};

enum {
    PP_WHY_NONE = 0,
    PP_WHY_STANDBY = 1, /* power.control standby from this helper */
    PP_WHY_NET = 2,     /* the loopback probe failed with a "network is going away" errno */
    PP_WHY_TAILNET = 3, /* the tailnet core closed its sockets: one of them failed that way */
    PP_WHY_OFF = 4,     /* power.control restart or power-off from this helper */
};

/* After a wake: a minute of running time before fan and kernel work (monotonic seconds). */
#define PP_SETTLE_S 60
/* Across one wake-watchdog poll, the wall clock running this far ahead of the monotonic one means
 * the process was frozen (13.60: the monotonic clock stops in rest). Same gap AVA1 rebinds on. A
 * thread the system throttled under a game moves both clocks alike and is not a wake. */
#define PP_FROZEN_GAP_S 10
/* A failing probe that was not followed by a rest: back to NORMAL this long after the last failure. */
#define PP_NET_HOLD_S 30
/* Our own standby request that never put the console to rest. */
#define PP_STANDBY_HOLD_S 180
/* From our own rest, restart or power-off request the helper starts nothing new, for at most this
 * long (power_phase_falling_asleep). A request the console ignored must not leave a helper that
 * refuses work. */
#define PP_FALLING_S 90
/* The tailnet core going down by itself with no rest following: back to NORMAL this long after it,
 * doubled for each one in a row (within PP_TAILNET_WINDOW_S of the one before), at most
 * PP_TAILNET_HOLD_MAX_S. The core then reconnects; one that keeps failing waits longer each time
 * instead of flapping. */
#define PP_TAILNET_WINDOW_S 900
#define PP_TAILNET_HOLD_MAX_S 480
/* Healthy probes in a row before the network counts as back. */
#define PP_OK_PROBES 2
/* The errno the PS5 returns from socket calls while it goes to rest (0xA3). */
#define PP_ERRNO_SONY_REST 163

typedef struct {
    int phase;
    int why;           /* PP_WHY_*, meaningful in GOING_DOWN */
    int64_t down_s;    /* monotonic s of the last going-down signal */
    int64_t wake_s;    /* monotonic s when the last wake was seen */
    int ok_streak;     /* healthy probes in a row */
    uint32_t downs;    /* going-down episodes seen */
    uint32_t wakes;    /* wakes seen */
    uint32_t tn_downs; /* the tailnet core going down by itself, in a row (PP_TAILNET_WINDOW_S) */
    int64_t tn_down_s; /* monotonic s of the last one */
} pp_state;

static inline void pp_init(pp_state *s) {
    s->phase = PP_NORMAL;
    s->why = PP_WHY_NONE;
    s->down_s = 0;
    s->wake_s = 0;
    s->ok_streak = PP_OK_PROBES; /* a fresh helper starts with a working network */
    s->downs = 0;
    s->wakes = 0;
    s->tn_downs = 0;
    s->tn_down_s = 0;
}

/* How long a GOING_DOWN that the tailnet core started waits for a rest before it is a false alarm. */
static inline int64_t pp_tailnet_hold_s(const pp_state *s) {
    uint32_t sh = s->tn_downs > 1 ? s->tn_downs - 1 : 0;
    int64_t hold = (int64_t)PP_NET_HOLD_S << (sh > 4 ? 4 : sh);
    return hold > PP_TAILNET_HOLD_MAX_S ? PP_TAILNET_HOLD_MAX_S : hold;
}

/* Either clock moving this far across one 5 s poll: the process was frozen. Measured on the Pro
 * (13.60, 2026-11-09), the clocks disagree from rest to rest: once both moved 411 s, once the
 * monotonic clock moved 284 s while the wall clock moved 5 s (reset on wake). A thread a game
 * throttles stalls seconds, not a minute; a wall clock set forward by a minute or more while
 * running only holds background work for the settle minute, which is harmless. */
#define PP_FROZEN_POLL_S 60

/* A wall clock stepped forward while the helper runs looks the same to these rules as a wake. The
 * step this helper makes itself (the app's time sync, sys_time_set) is taken out before they run
 * (sys_time_clocks_now, wake_watchdog.c). A step made by the system or the user is not: no signal
 * the helper has reliably comes before every rest (a background wake that rested again was seen with
 * no failing probe, only the tailnet core noticing), so requiring one would miss real wakes, and a
 * missed wake runs fan and kernel work while the console resumes. Such a step holds background work
 * for the settle minute. */
/* What the clocks' movement across one poll says (pp_classify_clocks). */
enum {
    PP_CLK_STEADY = 0,      /* an ordinary poll */
    PP_CLK_REST = 1,        /* the process was frozen: a rest, for sure */
    PP_CLK_REST_UNSURE = 2, /* the wall clock ran ahead with no sign of rest first: a rest, or a clock set forward */
    PP_CLK_WALL_SET = 3,    /* the wall clock moved back against the monotonic one: a clock change, never a rest */
};

/* The decision, from the clocks' movement across one 5 s poll (seconds) and whether a sign of rest
 * came first (rest_sign: GOING_DOWN before this poll, or the tailnet core closing itself on it).
 *
 *   1. The monotonic clock moved more than PP_FROZEN_POLL_S: REST. Nothing sets the monotonic clock,
 *      so a clock change never moves it; only a freeze the system counted does (Pro, 13.60: 411 s
 *      and 284 s were seen). A thread a game throttles stalls seconds, not a minute.
 *   2. The wall clock ran more than PP_FROZEN_GAP_S ahead of the monotonic one: the monotonic clock
 *      stopped while the process was frozen (13.60), or the clock was set forward while the process
 *      ran. The clocks alone cannot tell these apart: FreeBSD's uptime clock is the monotonic one
 *      (both read the same counter), so on 13.60 no clock but the wall clock counts the rest. A sign of
 *      rest first makes it REST; without one it is REST_UNSURE, which is handled as a wake (holding
 *      background work for the settle minute and rebinding listeners is harmless after a clock
 *      change; missing a wake is not) and logged as unsure. The wake watchdog writes nothing either
 *      way unless the ucred really changed (wake_watchdog.h).
 *   3. The wall clock fell more than PP_FROZEN_GAP_S behind the monotonic one (and rule 1 did not
 *      apply): WALL_SET, the clock was set back. Never a wake.
 *   4. Both moved more than PP_FROZEN_POLL_S together (the monotonic one past PP_FROZEN_POLL_S -
 *      PP_FROZEN_GAP_S, so not a clock change): REST.
 *
 * The helper's own clock step (the app's time sync) is taken out before this runs
 * (sys_time_clocks_now). */
static inline int pp_classify_clocks(int64_t real_elapsed_s, int64_t mono_elapsed_s, int rest_sign) {
    int64_t gap = real_elapsed_s - mono_elapsed_s;
    if (mono_elapsed_s > PP_FROZEN_POLL_S) return PP_CLK_REST;
    if (gap > PP_FROZEN_GAP_S) return rest_sign ? PP_CLK_REST : PP_CLK_REST_UNSURE;
    if (gap < -PP_FROZEN_GAP_S) return PP_CLK_WALL_SET;
    if (real_elapsed_s > PP_FROZEN_POLL_S) return PP_CLK_REST;
    return PP_CLK_STEADY;
}

/* On a wake the monotonic clock can show the rest at once and the wall clock only seconds later (Fat,
 * 13.60: mono +167 s, then real +171 s six seconds on). `owed_s` is how far the wall clock was behind at
 * that wake, `since_s` how long ago it was: a wall clock that now runs ahead by the same amount catches
 * up with that rest and is no second one. A real second rest within the settle minute has a sign of
 * rest first, freezes the monotonic clock too, or has another length. */
#define PP_CATCH_UP_SLACK_S 15
static inline int pp_wall_catches_up(int clk, int64_t real_elapsed_s, int64_t mono_elapsed_s, int64_t owed_s,
                                     int64_t since_s) {
    int64_t off = real_elapsed_s - mono_elapsed_s - owed_s;
    return clk == PP_CLK_REST_UNSURE && owed_s > 0 && since_s < PP_SETTLE_S && off <= PP_CATCH_UP_SLACK_S &&
           off >= -PP_CATCH_UP_SLACK_S;
}

/* Is it handled as a wake? */
static inline int pp_clk_is_wake(int clk) { return clk == PP_CLK_REST || clk == PP_CLK_REST_UNSURE; }

/* How long the console rested, for the logs and the power.woke event: the larger movement (the one
 * clock that kept counting). */
static inline int64_t pp_rest_s(int64_t real_elapsed_s, int64_t mono_elapsed_s) {
    return real_elapsed_s > mono_elapsed_s ? real_elapsed_s : mono_elapsed_s;
}

/* Did the clocks' movement across one poll say the process was frozen (no sign of rest known)? */
static inline int pp_clocks_say_frozen(int64_t real_elapsed_s, int64_t mono_elapsed_s) {
    return pp_clk_is_wake(pp_classify_clocks(real_elapsed_s, mono_elapsed_s, 0));
}

static inline const char *pp_clk_name(int clk) {
    return clk == PP_CLK_REST          ? "rest"
           : clk == PP_CLK_REST_UNSURE ? "rest_or_clock_set_forward"
           : clk == PP_CLK_WALL_SET    ? "clock_set_back"
                                       : "steady";
}

/* Does a failing socket call with this errno say "the network is going away"? Resource limits
 * (EMFILE, ENOBUFS, ...) and retries (EINTR, EAGAIN) do not. */
static inline int pp_errno_means_down(int e) {
    return e == PP_ERRNO_SONY_REST || e == ENETDOWN || e == ENETUNREACH || e == EHOSTDOWN || e == EADDRNOTAVAIL;
}

/* Our own power request: PP_WHY_STANDBY or PP_WHY_OFF. 1 when the phase changed. */
static inline int pp_on_power_request(pp_state *s, int why, int64_t now_s) {
    int changed = s->phase != PP_GOING_DOWN || s->why != why;
    if (s->phase != PP_GOING_DOWN) s->downs++;
    s->phase = PP_GOING_DOWN;
    s->why = why;
    s->down_s = now_s;
    s->ok_streak = 0;
    return changed;
}

static inline int pp_on_standby(pp_state *s, int64_t now_s) { return pp_on_power_request(s, PP_WHY_STANDBY, now_s); }

/* The tailnet core closed its sockets by itself (tailnet_node_take_down). 1 when the phase changed.
 * From WAKING too: a console the system woke in the background can rest again within seconds
 * (measured on the Phat, 12.4.1), and the settle minute still counts from the wake. */
static inline int pp_on_tailnet_down(pp_state *s, int64_t now_s) {
    s->tn_downs = s->tn_downs && now_s - s->tn_down_s < PP_TAILNET_WINDOW_S ? s->tn_downs + 1 : 1;
    s->tn_down_s = now_s;
    s->ok_streak = 0;
    if (s->phase == PP_GOING_DOWN) {
        if (s->down_s < now_s) s->down_s = now_s; /* the hold counts from the latest signal */
        return 0;
    }
    s->phase = PP_GOING_DOWN;
    s->why = PP_WHY_TAILNET;
    s->down_s = now_s;
    s->downs++;
    return 1;
}

/* The clocks jumped apart: the process was frozen. 1 (always a transition worth logging). */
static inline int pp_on_wake(pp_state *s, int64_t now_s) {
    s->phase = PP_WAKING;
    s->why = PP_WHY_NONE;
    s->wake_s = now_s;
    s->ok_streak = 0;
    s->wakes++;
    return 1;
}

/* A helper that starts right after a wake it did not see itself (the helper before it is alive but
 * deaf, the state a rest leaves it in): the settle minute, without counting a wake (nobody has a
 * listener to rebind yet) and with the network taken as usable (this process has fresh sockets). */
static inline void pp_assume_wake(pp_state *s, int64_t now_s) {
    s->phase = PP_WAKING;
    s->why = PP_WHY_NONE;
    s->wake_s = now_s;
    s->ok_streak = PP_OK_PROBES;
}

/* Between two polls: does background work wait, though the phase still says NORMAL? The poll runs
 * every 5 s, so for up to that long after a wake the phase is the one from before the rest, and a
 * thread that wakes first would touch the fan controller or the kernel while the console resumes.
 * The movement since the last poll is judged by the poll's own rule (pp_classify_clocks), so this
 * never says "wake" where the poll about to run would not. gap_s: how long ago (monotonic) such a
 * movement was first seen. A poll always comes within seconds; if none does (its thread is stuck),
 * the hold ends after the settle time and the phase alone decides again. */
static inline int pp_gap_holds(int64_t real_elapsed_s, int64_t mono_elapsed_s, int64_t gap_s) {
    return pp_clocks_say_frozen(real_elapsed_s, mono_elapsed_s) && gap_s < PP_SETTLE_S;
}

/* Time passing with no new signal. 1 when the phase changed (back to NORMAL). */
static inline int pp_on_tick(pp_state *s, int64_t now_s) {
    if (s->ok_streak < PP_OK_PROBES) return 0;
    if (s->phase == PP_GOING_DOWN) {
        int64_t hold = s->why == PP_WHY_STANDBY || s->why == PP_WHY_OFF ? PP_STANDBY_HOLD_S
                       : s->why == PP_WHY_TAILNET ? pp_tailnet_hold_s(s)
                                                  : PP_NET_HOLD_S;
        if (now_s - s->down_s < hold) return 0;
        if (s->wakes && now_s - s->wake_s < PP_SETTLE_S) return 0; /* a wake's settle minute still runs */
    } else if (s->phase == PP_WAKING) {
        if (now_s - s->wake_s < PP_SETTLE_S) return 0;
    } else {
        return 0;
    }
    s->phase = PP_NORMAL;
    s->why = PP_WHY_NONE;
    return 1;
}

/* One probe result: ok, or the errno it failed with. 1 when the phase changed. While WAKING a
 * failure only says the network is not back yet (or the console is going down again): the phase
 * stays WAKING, so the settle minute still counts from the wake, and the network is unusable. */
static inline int pp_on_probe(pp_state *s, int ok, int err, int64_t now_s) {
    if (ok) {
        if (s->ok_streak < 1000) s->ok_streak++;
        return pp_on_tick(s, now_s);
    }
    if (!pp_errno_means_down(err)) return 0; /* out of descriptors etc.: not a power transition */
    s->ok_streak = 0;
    if (s->phase == PP_NORMAL) {
        s->phase = PP_GOING_DOWN;
        s->why = PP_WHY_NET;
        s->down_s = now_s;
        s->downs++;
        return 1;
    }
    if (s->phase == PP_GOING_DOWN) s->down_s = now_s;
    return 0;
}

/* Hold off hardware and kernel work (fan re-apply, ucred look). */
static inline int pp_quiet(const pp_state *s) { return s->phase != PP_NORMAL; }

/* May networking that is not needed to answer the user (the tailnet node) run? */
static inline int pp_net_usable(const pp_state *s) {
    return s->phase == PP_NORMAL || (s->phase == PP_WAKING && s->ok_streak >= PP_OK_PROBES);
}

static inline const char *pp_phase_name(int phase) {
    return phase == PP_GOING_DOWN ? "going_down" : phase == PP_WAKING ? "waking" : "normal";
}

static inline const char *pp_why_name(int why) {
    return why == PP_WHY_STANDBY   ? "standby_request"
           : why == PP_WHY_NET     ? "socket_errors"
           : why == PP_WHY_TAILNET ? "tailnet_closed_itself"
           : why == PP_WHY_OFF     ? "restart_or_power_off_request"
                                   : "none";
}

/* ── What the system says itself (#1454) ───────────────────────────────── */

/* Two event flags of the system's state manager, seen on FW 14.42:
 *   SceSystemStateMgrInfo    low 16 bits: 1000 awake, 500 preparing, 300 suspending
 *   SceSystemStateMgrStatus  0x200000 the home screen is leaving, 0x700 off / restart / standby
 * Status changes about 22 s before the console suspends, and also for a restart. Its bits 0x80000 and
 * 0x40000 are left out on purpose: 0x80000 can stay set after a wake. */
#define PP_FLAG_AWAKE 1000u
#define PP_FLAG_LEAVING 0x200700ULL
/* An announcement that no wake and no "awake" ends is dropped after this long. */
#define PP_ANNOUNCED_MAX_S 180
/* After this many announcements in a row with no rest behind them, the flags mean something else on this
 * firmware: they are not listened to until a real wake. Cheats and more wait while one lasts. */
#define PP_FALSE_ALARMS 3
static inline int pp_flags_awake(uint64_t info, uint64_t status) {
    return (info & 0xffff) == PP_FLAG_AWAKE && (status & PP_FLAG_LEAVING) == 0;
}

/* ── The live state (power_phase.c, console build) ─────────────────────── */

/* Our power.control standby is about to run. Safe from any thread. */
void power_phase_note_standby(void);
/* Our power.control restart or power-off is about to run (#1184): the same quiet until the console is
 * gone, or for PP_STANDBY_HOLD_S when it ignored the request. Safe from any thread. */
void power_phase_note_off(void);
/* The console said no to the rest: nothing is falling asleep. Safe from any thread. */
void power_phase_rest_refused(void);
/* 1 from our own power request until a wake is seen, at most PP_FALLING_S. The console shuts down
 * piece by piece for up to 80 s with this helper still answering; a PS4 Pro that was given work in
 * that time dropped off the network and needed its power button (PS4Upload, 2026-12-23). So nothing
 * new is started then (ava1_glue.c, webui_queue.c); what runs goes on. Only for a request made here: the other signs of
 * a rest can be false alarms, and those must not refuse a person's work. Any thread. */
int power_phase_falling_asleep(void);
/* Called by the wake watchdog after each poll with the clocks' movement across it. Runs the probe,
 * updates the phase (a wake when pp_classify_clocks says REST or REST_UNSURE; on a wake it also
 * emits the console event power.woke {"rest_s","sure","wakes"}), pauses/resumes the tailnet node, rotates
 * stderr.log when it grew too big, and logs transitions. Returns the phase after the update. */
int power_phase_poll(int64_t real_elapsed_s, int64_t mono_elapsed_s);
/* The clocks the last poll was made with (the ones read before it), given after it: from here
 * power_phase_quiet() notices a wake by itself until the next poll. */
void power_phase_note_clocks(int64_t real_s, int64_t mono_s);
/* on = 1, once at start-up: hold background work for the settle minute (pp_assume_wake). on = 0: take
 * that back, when no wake watchdog runs to end it. */
void power_phase_assume_wake(int on);
/* A look at the system's flags and the clocks, between two polls: when the flags say the console is
 * going down (pp_flags_awake), or the clocks say that it rested, nothing more is written to the drive
 * from now on, and the poll decides the rest (#1454). The clocks are for a rest that came with no sign
 * first; after one that did, the hold has lasted all through it. Cheap; any thread. */
void power_phase_look(void);
/* A connection just ended by itself. Going to rest from the PS5's own menu, that is the first sign, up
 * to a poll before the probe's: when the probe fails too, nothing is written from now on, and the next
 * poll decides whether it was a rest. Never waits for a lock; any thread. */
void power_phase_connection_lost(void);
/* The process is about to exit (or no wake watchdog runs): the lines kept in memory are written, and
 * nothing is held from here on. A file write, so on an exit after its watchdog is armed. */
void power_phase_exiting(void);
/* 1 while fan and kernel work, and writes to the drive nobody asked for (#1454), should wait: any phase
 * but NORMAL, the system said that it is going down, or the clocks since the last poll say the console
 * rested and that poll has not run yet (pp_gap_holds). Never waits, any thread. */
int power_phase_quiet(void);
/* Current phase (PP_*), lock-free. */
int power_phase_current(void);
/* Wakes seen since start (each REST or REST_UNSURE poll), lock-free. A listener that compares it
 * with the count it last saw rebinds when it moved: on 13.60 the process survives rest but its
 * listeners go deaf. */
unsigned power_phase_wakes(void);

#endif /* PS5UPLOAD2_POWER_PHASE_H */
