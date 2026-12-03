/* SPDX-License-Identifier: GPL-3.0-or-later
 * 16K packets' safety net (PS5Upload, #986). Most switches, 10G ones included, do not pass frames
 * over about 9K. A PC set to 16K behind such a switch has its large frames dropped on the way, and
 * TCP through the adapter stalls; a PC or switch at 9000 just never sends one. Neither is visible in
 * the settings, so the adapter watches what arrives and falls back to 9000 for the rest of the
 * session, saying why:
 *  - none: 64 MiB came in and not one frame was larger than a 9000-MTU frame, so nothing on the way
 *    carries 16K (no harm done, nothing to gain either);
 *  - dropped: no 16K frame ever arrived, the PC offered a segment size over 9000's, and TCP
 *    segments kept arriving after a hole (the frames in between went missing): a switch on the way
 *    drops them.
 * Pure: net.c feeds it under lwIP's core lock and main.c reads the verdict. Host-tested in
 * payload/tests/usbnet_selftest.c. */
#ifndef USBN_HUGE_WATCH_H
#define USBN_HUGE_WATCH_H

#include "frame.h"

#include <stdint.h>

#define HUGE_WATCH_BYTES (64ull * 1024 * 1024)
#define HUGE_WATCH_GAPS 3 /* a stalled connection sees only a few: the small segments ending a write */
/* A frame of a 9000 MTU with a VLAN tag: anything larger only fits a 16K path. */
#define HUGE_WATCH_FRAME (LARGE_FRAME + 4)
/* The segment size of a 9000 MTU: a PC offering more is set above 9000. */
#define HUGE_WATCH_MSS (LARGE_MTU - 40)

enum huge_verdict { HUGE_KEEP = 0, HUGE_NONE_ARRIVED = 1, HUGE_DROPPED = 2 };

struct huge_watch {
    int armed;           /* 16K packets in use and not fallen back yet */
    uint64_t bytes;      /* received since it was armed */
    uint64_t big;        /* frames larger than HUGE_WATCH_FRAME */
    uint64_t gaps;       /* TCP segments past a hole while no large frame had arrived */
    unsigned peer_mss;   /* the largest segment size a PC offered */
};

static inline void huge_watch_arm(struct huge_watch *w, int on)
{
    w->armed = on != 0;
    w->bytes = w->big = w->gaps = 0;
    w->peer_mss = 0;
}

static inline void huge_watch_frame(struct huge_watch *w, size_t len)
{
    if (!w->armed) return;
    w->bytes += len;
    if (len > HUGE_WATCH_FRAME) w->big++;
}

static inline void huge_watch_mss(struct huge_watch *w, unsigned mss)
{
    if (w->armed && mss > w->peer_mss) w->peer_mss = mss;
}

/* A TCP segment of a connection in use arrived beyond what was expected next. */
static inline void huge_watch_gap(struct huge_watch *w)
{
    if (w->armed && !w->big) w->gaps++;
}

static inline enum huge_verdict huge_watch_verdict(const struct huge_watch *w)
{
    if (!w->armed || w->big) return HUGE_KEEP;
    if (w->peer_mss > HUGE_WATCH_MSS && w->gaps >= HUGE_WATCH_GAPS) return HUGE_DROPPED;
    if (w->bytes >= HUGE_WATCH_BYTES) return HUGE_NONE_ARRIVED;
    return HUGE_KEEP;
}

static inline const char *huge_verdict_why(enum huge_verdict v)
{
    switch (v) {
    case HUGE_NONE_ARRIVED:
        return "no 16K packet arrived, so your computer or a switch on the way uses 9000: 9000 for this session";
    case HUGE_DROPPED:
        return "16K packets from your computer went missing on the way (a switch that does not pass them?): 9000 for this "
               "session";
    default:
        return "";
    }
}

#endif
