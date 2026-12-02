/* SPDX-License-Identifier: GPL-3.0-or-later
 * See perf.h (PS5Upload, #986). */
#include "perf.h"
#include "usbn_log.h"

#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

struct perf_counts g_perf;

/* The monotonic clock the daemon already reads on every frame it sends (vendor.c's deadlines), so
 * the counters add no kind of call the data path did not make before. Not the CPU's cycle counter:
 * whether user code may read it on the console is not known here. */
uint64_t perf_ticks(void)
{
    struct timespec ts;

    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
}

void perf_read(struct perf_counts *out)
{
    const uint64_t *from = (const uint64_t *)&g_perf;
    uint64_t *to = (uint64_t *)out;
    size_t i;

    for (i = 0; i < sizeof g_perf / sizeof(uint64_t); i++) to[i] = __atomic_load_n(&from[i], __ATOMIC_RELAXED);
}

static double share(uint64_t part, uint64_t whole)
{
    if (!whole) return 0;
    if (part > whole) part = whole;
    return (double)part * 100.0 / (double)whole;
}

static double per(double n, double d)
{
    return d > 0 ? n / d : 0;
}

#define D(field) (after->field >= before->field ? after->field - before->field : 0)

void perf_summarize(const struct perf_counts *before, const struct perf_counts *after, double secs, double ticks_per_us,
                    struct perf_summary *out)
{
    uint64_t loop = D(rx_loop), poll = D(rx_poll), nap = D(rx_nap), lwip = D(rx_lwip), xfers = D(xfers), naps = D(naps);
    /* Pipelined (vendor.h): lwIP runs in its own thread, so the receive thread's time is poll, nap
     * and USB, and lwIP's share is of its own thread's time. */
    uint64_t lw_loop = D(lw_loop), frames = D(net_frames), whole = D(net_whole), chained = D(net_chained);
    uint64_t known = poll + nap + (lw_loop ? 0 : lwip);
    double wall_ticks = secs * 1e6 * ticks_per_us;

    memset(out, 0, sizeof *out);
    out->secs = secs;
    out->rx_mb_s = per((double)D(xfer_bytes) / 1e6, secs);
    out->fwd_mb_s = per((double)D(fwd_bytes) / 1e6, secs);
    out->rx_lwip_pct = lw_loop ? share(lwip, lw_loop) : share(lwip, loop);
    out->rx_poll_pct = share(poll, loop);
    out->rx_nap_pct = share(nap, loop);
    out->rx_usb_pct = share(loop > known ? loop - known : 0, loop);
    out->naps_s = per((double)naps, secs);
    out->nap_us = per(per((double)nap, ticks_per_us), (double)naps);
    out->xfers_s = per((double)xfers, secs);
    out->xfer_kib = per((double)D(xfer_bytes) / 1024.0, (double)xfers);
    out->frames_per_xfer = per((double)D(xfer_frames), (double)xfers);
    out->ring_empty_s = per((double)D(ring_empty), secs);
    out->batch_max = (unsigned)after->batch_max;
    out->tx_wait_pct = wall_ticks > 0 ? (double)D(tx_wait) * 100.0 / wall_ticks : 0;
    out->tx_xfers_s = per((double)D(tx_xfers), secs);
    out->fwd_read_pct = share(D(fwd_read), D(fwd_alive));
    out->fwd_write_pct = share(D(fwd_write), D(fwd_alive));
    out->fwd_read_kib = per((double)D(fwd_bytes) / 1024.0, (double)D(fwd_reads));
    out->rx_depth = (unsigned)after->rx_depth;
    out->ring_avg = per((double)D(ring_waiting), (double)D(ring_reaps));
    out->drops_s = per((double)D(net_drops), secs);
    out->rx_kib = (unsigned)after->rx_kib;
    out->rx_mode = (unsigned)after->rx_mode;
    out->rx_core = (unsigned)after->rx_core;
    out->lw_core = (unsigned)after->lw_core;
    out->lw_wait_pct = share(D(lw_wait), lw_loop);
    out->q_avg = per((double)D(q_waiting), (double)D(q_pops));
    out->q_max = (unsigned)after->q_max;
    out->starved_s = per((double)D(rx_starved), secs);
    out->frame_avg = per((double)D(net_bytes), (double)frames);
    out->chained_pct = share(chained, whole + chained);
    out->lanes = (unsigned)after->lanes;
    out->mtu = (unsigned)after->mtu;
    /* Enough frames to judge (a busy stretch has hundreds of thousands), large packets on, and
     * the PC's frames still small on average. */
    out->small_frames = after->mtu > 1500 && frames >= 1000 && out->frame_avg < SMALL_FRAME_BYTES;
}

#undef D

size_t perf_json(char *out, size_t cap, const struct perf_summary *s, double ago_s)
{
    int n = snprintf(out, cap,
                     "{\"secs\":%.0f,\"ago_s\":%.0f,\"rx_mb_s\":%.1f,\"fwd_mb_s\":%.1f,"
                     "\"rx_lwip_pct\":%.1f,\"rx_poll_pct\":%.1f,\"rx_nap_pct\":%.1f,\"rx_usb_pct\":%.1f,"
                     "\"naps_s\":%.0f,\"nap_us\":%.1f,\"xfers_s\":%.0f,\"xfer_kib\":%.1f,\"frames_per_xfer\":%.1f,"
                     "\"ring_empty_s\":%.1f,\"batch_max\":%u,\"tx_wait_pct\":%.1f,\"tx_xfers_s\":%.0f,"
                     "\"fwd_read_pct\":%.1f,\"fwd_write_pct\":%.1f,\"fwd_read_kib\":%.1f,"
                     "\"rx_depth\":%u,\"ring_avg\":%.1f,\"drops_s\":%.1f,"
                     "\"rx_kib\":%u,\"rx_mode\":%u,\"rx_core\":%u,\"lw_core\":%u,\"lw_wait_pct\":%.1f,\"q_avg\":%.1f,"
                     "\"q_max\":%u,\"starved_s\":%.1f,\"frame_avg\":%.0f,\"chained_pct\":%.1f,\"lanes\":%u,\"mtu\":%u,"
                     "\"small_frames\":%u}",
                     s->secs, ago_s, s->rx_mb_s, s->fwd_mb_s, s->rx_lwip_pct, s->rx_poll_pct, s->rx_nap_pct, s->rx_usb_pct,
                     s->naps_s, s->nap_us, s->xfers_s, s->xfer_kib, s->frames_per_xfer, s->ring_empty_s, s->batch_max,
                     s->tx_wait_pct, s->tx_xfers_s, s->fwd_read_pct, s->fwd_write_pct, s->fwd_read_kib,
                     s->rx_depth, s->ring_avg, s->drops_s, s->rx_kib, s->rx_mode, s->rx_core, s->lw_core, s->lw_wait_pct,
                     s->q_avg, s->q_max, s->starved_s, s->frame_avg, s->chained_pct, s->lanes, s->mtu, s->small_frames);

    return n > 0 && (size_t)n < cap ? (size_t)n : 0;
}

size_t perf_line(char *out, size_t cap, const struct perf_summary *s)
{
    /* Three lines (two '\n'), each short enough for one log line. The third is the set-up and what
     * #986's fourth round added: the receive mode and transfer size, the frames lwIP took in, the
     * lanes, the lwIP thread and its queue, and whether the PC sends small frames. */
    int n = snprintf(out, cap,
                     "%.0f s at %.0f MB/s in, %.0f MB/s to the helper; receive thread: %.0f%% lwIP, %.0f%% USB, %.0f%% in poll, "
                     "%.0f%% napping (%.0f naps/s, %.0f us each)\n"
                     "USB: %.0f transfers/s of %.1f KiB (%.1f frames), %.1f of %u left waiting on average, none %.1f times/s, "
                     "at most %u at once, %.1f dropped/s; "
                     "sends waited %.1f%% (%.0f transfers/s); forward: %.0f%% waiting for data, %.0f%% writing to the helper, "
                     "%.0f KiB a read\n"
                     "set-up: %s receive, %u KiB transfers, MTU %u, frames of %.0f bytes on average (%.1f%% chained), %u lanes; "
                     "lwIP thread %.0f%% waiting for USB, queue %.1f on average and %u at most, %.1f times/s no free buffer; "
                     "cores %d and %d%s",
                     s->secs, s->rx_mb_s, s->fwd_mb_s, s->rx_lwip_pct, s->rx_usb_pct, s->rx_poll_pct, s->rx_nap_pct, s->naps_s,
                     s->nap_us, s->xfers_s, s->xfer_kib, s->frames_per_xfer, s->ring_avg, s->rx_depth, s->ring_empty_s, s->batch_max,
                     s->drops_s, s->tx_wait_pct,
                     s->tx_xfers_s, s->fwd_read_pct, s->fwd_write_pct, s->fwd_read_kib,
                     s->rx_mode ? "pipelined" : "classic", s->rx_kib, s->mtu, s->frame_avg, s->chained_pct, s->lanes, s->lw_wait_pct,
                     s->q_avg, s->q_max, s->starved_s, (int)s->rx_core - 1, (int)s->lw_core - 1,
                     s->small_frames ? "; the PC sends small frames: its Jumbo Packet setting is likely off" : "");

    return n > 0 && (size_t)n < cap ? (size_t)n : 0;
}

/* ---- the stretch keeper ---- */

struct mark {
    struct perf_counts c;
    long long ms;
};

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static struct mark g_window, g_start, g_end;
static int g_have_window, g_have_stretch, g_running;

static void mark_now(struct mark *m, long long now_ms)
{
    perf_read(&m->c);
    m->ms = now_ms;
}

static void summarize(const struct mark *a, const struct mark *b, struct perf_summary *out)
{
    perf_summarize(&a->c, &b->c, (double)(b->ms - a->ms) / 1000.0, 1000.0 /* perf_ticks() are nanoseconds */, out);
}

void perf_tick(long long now_ms)
{
    struct mark now;
    struct perf_summary window, stretch;
    int ended = 0;

    pthread_mutex_lock(&g_mu);
    if (!g_have_window) {
        mark_now(&g_window, now_ms);
        g_have_window = 1;
        pthread_mutex_unlock(&g_mu);
        return;
    }
    if (now_ms - g_window.ms < PERF_WINDOW_MS) {
        pthread_mutex_unlock(&g_mu);
        return;
    }
    mark_now(&now, now_ms);
    summarize(&g_window, &now, &window);
    if (window.rx_mb_s >= PERF_BUSY_MB_S) {
        if (!g_running) g_start = g_window;
        g_end = now;
        g_running = g_have_stretch = 1;
    } else if (g_running) {
        g_running = 0;
        ended = 1;
        summarize(&g_start, &g_end, &stretch);
    }
    g_window = now;
    pthread_mutex_unlock(&g_mu);
    if (ended) {
        char line[1280], *part, *next;

        if (perf_line(line, sizeof line, &stretch))
            for (part = line; part; part = next) {
                next = strchr(part, '\n');
                if (next) *next++ = '\0';
                say("busy stretch: %s", part);
            }
    }
}

size_t perf_status(char *out, size_t cap, long long now_ms)
{
    struct perf_summary s;
    long long end;
    int have, running;

    pthread_mutex_lock(&g_mu);
    have = g_have_stretch;
    running = g_running;
    if (have) summarize(&g_start, &g_end, &s);
    end = g_end.ms;
    pthread_mutex_unlock(&g_mu);
    if (!have) {
        if (cap < 5) return 0;
        memcpy(out, "null", 5);
        return 4;
    }
    return perf_json(out, cap, &s, running ? 0 : (double)(now_ms - end) / 1000.0);
}
