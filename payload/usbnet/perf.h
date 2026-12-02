/* SPDX-License-Identifier: GPL-3.0-or-later
 * Where an upload's time goes inside the USB adapter daemon (PS5Upload, #986). Counters only: the
 * data path does exactly what it did before; each stage adds a clock read around itself.
 *
 * Stages, all on the way from the adapter to the helper:
 *  - the receive thread (vendor.c): waiting in poll() for a USB transfer, the 50 µs nap after a
 *    poll that stayed ready, handing the frames to lwIP (net.c, under lwIP's core lock: copy, TCP,
 *    the ACKs it sends), and the rest (the USB ioctls that reap and re-arm transfers);
 *  - the USB transfers themselves: how many came back, how full (the chip packs frames into one
 *    transfer of up to 48 KiB), and how often every receive transfer had come back with none left
 *    waiting (the chip then has nowhere to put the next frames);
 *  - sending: the time a frame waited for room in a bulk OUT transfer (ACKs for an upload);
 *  - the forward to the helper (fwd.c, AVA1's port): per connection, the time spent waiting for
 *    data from lwIP and the time spent writing it to the helper's socket.
 *
 * The status (main.c) carries the last busy stretch as shares of its wall time, and the log a line
 * when one ends. perf_summarize and perf_json are pure, for the host test. */
#ifndef USBN_PERF_H
#define USBN_PERF_H

#include <stddef.h>
#include <stdint.h>

/* Every counter, cumulative since the start. Times are in perf_ticks(). */
struct perf_counts {
    uint64_t rx_loop, rx_poll, rx_nap, rx_lwip;     /* the receive thread: alive, and in each stage */
    uint64_t naps;
    uint64_t xfers, xfer_bytes, xfer_frames, ring_empty, batch_max;
    uint64_t tx_wait, tx_waits, tx_xfers;
    uint64_t fwd_alive, fwd_read, fwd_write, fwd_reads, fwd_bytes; /* toward the helper, AVA1's port */
    /* #986, second report: how full the receive ring stayed. Each time receive transfers came
     * back, how many were still waiting for the chip (summed, and the count of such times); the
     * receive depth in use (a reading, not a sum); and lwIP's dropped received frames (a reading
     * of net.c's count, which main.c copies here). */
    uint64_t ring_reaps, ring_waiting, rx_depth, net_drops;
    /* #986, fourth round. The receive set-up (readings): transfer size in KiB, mode (vendor.h's
     * enum vnd_rx_mode), and the core each receive thread was last seen on (+1; 0 unknown).
     * Pipelined mode's lwIP thread: alive, waiting for a filled transfer, the queue (summed length
     * at each take, takes, the longest), and the times an endpoint found no free buffer. */
    uint64_t rx_kib, rx_mode, rx_core, lw_core;
    uint64_t lw_loop, lw_wait, q_pops, q_waiting, q_max, rx_starved;
    /* Frames lwIP took in and their bytes (net.c's counts, copied by main.c: readings), the
     * frames that went into one buffer of the large-frame pool and those that had to be chained,
     * and how many AVA1 connections carried data in the last half second (fwd.c, a reading). */
    uint64_t net_frames, net_bytes, net_whole, net_chained, lanes;
    uint64_t mtu; /* the interface's MTU (a reading, main.c) */
};

extern struct perf_counts g_perf;

/* A monotonic tick count: nanoseconds of CLOCK_MONOTONIC. */
uint64_t perf_ticks(void);
static inline void perf_add(uint64_t *field, uint64_t n)
{
    __atomic_add_fetch(field, n, __ATOMIC_RELAXED);
}
static inline void perf_max(uint64_t *field, uint64_t n)
{
    uint64_t was = __atomic_load_n(field, __ATOMIC_RELAXED);

    while (n > was && !__atomic_compare_exchange_n(field, &was, n, 1, __ATOMIC_RELAXED, __ATOMIC_RELAXED)) {
    }
}
/* A consistent-enough copy of every counter (each one read atomically). */
void perf_read(struct perf_counts *out);

/* One stretch of time, from two readings of the counters `secs` apart, with `ticks_per_us`
 * ticks in a microsecond. Shares are of the receive thread's own time (rx_*), of the stretch's wall
 * time (tx_wait_pct), or of the forward threads' time (fwd_*). Rates are per second. */
struct perf_summary {
    double secs, rx_mb_s, fwd_mb_s;
    double rx_lwip_pct, rx_poll_pct, rx_nap_pct, rx_usb_pct;
    double naps_s, nap_us, xfers_s, xfer_kib, frames_per_xfer, ring_empty_s;
    unsigned batch_max;
    double tx_wait_pct, tx_xfers_s;
    double fwd_read_pct, fwd_write_pct, fwd_read_kib;
    unsigned rx_depth;
    double ring_avg, drops_s;
    /* #986, fourth round: the set-up (rx_kib, rx_mode 0 classic / 1 pipelined, the cores +1), the
     * lwIP thread's share waiting for USB (pipelined only), the queue's average and longest length,
     * endpoints that found no free buffer per second, the average frame lwIP took in, the share
     * of large frames chained from small buffers, the AVA1 data lanes, and small_frames: 1 when
     * large packets are on but the PC sent frames averaging under SMALL_FRAME_BYTES (its Jumbo
     * Packet setting is likely off). */
    unsigned rx_kib, rx_mode, rx_core, lw_core, q_max, lanes, mtu, small_frames;
    double lw_wait_pct, q_avg, starved_s, frame_avg, chained_pct;
};
/* Under this average frame size with large packets on, the PC is sending small frames. A
 * 1500-byte MTU gives at most 1514; 3000 leaves room for a mix with short frames and still tells
 * 9000 apart. */
#define SMALL_FRAME_BYTES 3000
void perf_summarize(const struct perf_counts *before, const struct perf_counts *after, double secs, double ticks_per_us,
                    struct perf_summary *out);
/* The summary as one JSON object (no leading comma), `ago_s` seconds after it ended. Returns
 * its length, or 0 if it does not fit. */
size_t perf_json(char *out, size_t cap, const struct perf_summary *s, double ago_s);
/* The same, as words for the log. */
size_t perf_line(char *out, size_t cap, const struct perf_summary *s);

/* The daemon's stretch keeper (main.c calls it once a second): a stretch is busy while the adapter
 * receives at least PERF_BUSY_MB_S. The last busy stretch, running or ended, is what the status
 * shows; one that ends is said in the log. */
#define PERF_BUSY_MB_S 20.0
#define PERF_WINDOW_MS 2000
void perf_tick(long long now_ms);
/* The last busy stretch as JSON ("null" before there was one). */
size_t perf_status(char *out, size_t cap, long long now_ms);

#endif
