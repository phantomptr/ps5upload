/* Where an upload's time goes in the USB adapter daemon (payload/usbnet/perf.c, #986), on the host:
 *   - the shares and rates a stretch is summed up as, from two readings of the counters;
 *   - the JSON the daemon's status carries, which the helper copies as it is (usbnet_util.c's
 *     usbnet_perf_object, which takes nothing nested and no odd character), and the log lines;
 *   - the stretch keeper: idle windows are left out, a busy stretch is what the status shows
 *     while it runs and after it ends, and its end is said in the log. */
#include "usbnet.h"

#include "../usbnet/perf.h"

#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int failures;
static void check(int ok, const char *label) {
    printf("  %s %s\n", ok ? "PASS" : "FAIL", label);
    if (!ok) failures++;
}

static char g_said[8][600];
static int g_says;
void say(const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(g_said[g_says % 8], sizeof g_said[0], fmt, ap);
    va_end(ap);
    g_says++;
}

static double field(const char *json, const char *key) {
    char want[48];
    const char *p;
    snprintf(want, sizeof want, "\"%s\":", key);
    p = strstr(json, want);
    return p ? strtod(p + strlen(want), NULL) : -1;
}

static void test_summary(void) {
    struct perf_counts a, b;
    struct perf_summary s;
    char json[700], copy[800], line[700], *nl;
    memset(&a, 0, sizeof a);
    memset(&b, 0, sizeof b);
    /* 10 s, 1 tick per ns (1000 per us). The receive thread lived 10 s: 4 s in lwIP, 3 s in poll,
     * 1 s napping over 10,000 naps (100 us each), so 2 s on the USB calls. */
    b.rx_loop = 10000000000ULL;
    b.rx_lwip = 4000000000ULL;
    b.rx_poll = 3000000000ULL;
    b.rx_nap = 1000000000ULL;
    b.naps = 10000;
    b.xfers = 50000;
    b.xfer_bytes = 50000ULL * 40960; /* 40 KiB each: 204.8 MB/s */
    b.xfer_frames = 50000ULL * 5;
    b.ring_empty = 30;
    b.batch_max = 8;
    b.tx_wait = 500000000ULL; /* 0.5 s of 10 */
    b.tx_xfers = 20000;
    /* two forwards, 10 s each: 15 s waiting for data, 4 s writing to the helper */
    b.fwd_alive = 20000000000ULL;
    b.fwd_read = 15000000000ULL;
    b.fwd_write = 4000000000ULL;
    b.fwd_reads = 20000;
    b.fwd_bytes = 20000ULL * 100 * 1024;
    /* the ring: 25,000 batches came back with 750,000 transfers still waiting in all (30 each), the
     * depth now 32; lwIP dropped 40 frames in the 10 s */
    b.ring_reaps = 25000;
    b.ring_waiting = 750000;
    b.rx_depth = 32;
    a.net_drops = 100;
    b.net_drops = 140;
    perf_summarize(&a, &b, 10.0, 1000.0, &s);
    check(s.rx_mb_s > 204.7 && s.rx_mb_s < 204.9 && s.fwd_mb_s > 204.7 && s.fwd_mb_s < 204.9, "MB/s in and to the helper");
    check(s.rx_lwip_pct == 40 && s.rx_poll_pct == 30 && s.rx_nap_pct == 10 && s.rx_usb_pct == 20,
          "the receive thread's time: lwIP, poll, naps, and the rest on USB");
    check(s.naps_s == 1000 && s.nap_us == 100, "naps per second and how long one took");
    check(s.xfers_s == 5000 && s.xfer_kib == 40 && s.frames_per_xfer == 5 && s.ring_empty_s == 3 && s.batch_max == 8,
          "USB transfers: rate, fill, frames, none left waiting, the largest batch");
    check(s.tx_wait_pct == 5 && s.tx_xfers_s == 2000, "sends: the share of time spent waiting for room");
    check(s.fwd_read_pct == 75 && s.fwd_write_pct == 20 && s.fwd_read_kib == 100, "the forward: waiting for data, writing, a read");
    check(s.ring_avg == 30 && s.rx_depth == 32 && s.drops_s == 4,
          "the ring: transfers left waiting on average, the depth in use, lwIP's drops per second");

    check(perf_json(json, sizeof json, &s, 12) > 0 && field(json, "rx_mb_s") > 204 && field(json, "ago_s") == 12 &&
              field(json, "rx_nap_pct") == 10 && field(json, "fwd_write_pct") == 20 && field(json, "rx_depth") == 32 &&
              field(json, "ring_avg") == 30 && field(json, "drops_s") == 4,
          "the status's JSON carries the figures");
    check(usbnet_perf_object("{\"ok\":true,\"perf\":{\"a\":1}}", copy, sizeof copy) == 7 && !strcmp(copy, "{\"a\":1}"),
          "the helper copies the daemon's object");
    {
        char status[900];
        snprintf(status, sizeof status, "{\"ok\":true,\"perf\":%s,\"forwards\":[]}", json);
        check(usbnet_perf_object(status, copy, sizeof copy) == strlen(json) && !strcmp(copy, json),
              "what the daemon writes is what the helper passes on");
    }
    check(usbnet_perf_object("{\"perf\":null}", copy, sizeof copy) == 0 && !copy[0], "null: nothing");
    check(usbnet_perf_object("{\"ok\":true}", copy, sizeof copy) == 0 && usbnet_perf_object(NULL, copy, sizeof copy) == 0,
          "no member: nothing");
    check(usbnet_perf_object("{\"perf\":{\"a\":{\"b\":1}}}", copy, sizeof copy) == 0 &&
              usbnet_perf_object("{\"perf\":{\"a\":\"x\\\"}\"}", copy, sizeof copy) == 0 &&
              usbnet_perf_object("{\"perf\":{\"a\":1", copy, sizeof copy) == 0 &&
              usbnet_perf_object("{\"perf\":{\"A b\":1}}", copy, sizeof copy) == 0,
          "anything nested, escaped, cut short or with other characters is not copied");
    check(usbnet_perf_object("{\"perf\":{\"a\":12345}}", copy, 8) == 0 && !copy[0], "nor one that does not fit");

    {
        struct perf_summary big = s;
        big.secs = 99999;
        big.rx_mb_s = big.fwd_mb_s = 99999;
        big.naps_s = big.xfers_s = big.tx_xfers_s = 9999999;
        big.batch_max = 4000000000u;
        big.rx_depth = 4000000000u;
        big.ring_avg = big.drops_s = 9999999;
        check(perf_line(line, sizeof line, &big) > 0 && (nl = strchr(line, '\n')) != NULL &&
                  (size_t)(nl - line) + sizeof "busy stretch: " < 500 && strlen(nl + 1) + sizeof "busy stretch: " < 500,
              "the log's two lines each fit a log line, even with large figures");
    }
}

static void at(long long ms) {
    perf_tick(ms);
}

static void test_keeper(void) {
    char json[700];
    long long t = 1000000;
    memset(&g_perf, 0, sizeof g_perf);
    g_says = 0;
    check(perf_status(json, sizeof json, t) == 4 && !strcmp(json, "null"), "no busy stretch yet: null");
    at(t);
    /* idle: 1 MB in 2 s */
    g_perf.xfer_bytes += 1000000;
    t += PERF_WINDOW_MS;
    at(t);
    check(perf_status(json, sizeof json, t) == 4, "an idle window is not a stretch");
    /* busy: three windows of 2 s at 200 MB/s, then 100 MB/s; the forward carries the same */
    g_perf.xfer_bytes += 400000000;
    g_perf.fwd_bytes += 400000000;
    t += PERF_WINDOW_MS;
    at(t);
    check(perf_status(json, sizeof json, t) > 0 && field(json, "secs") == 2 && field(json, "rx_mb_s") == 200 &&
              field(json, "ago_s") == 0,
          "a busy window starts a stretch, shown while it runs");
    g_perf.xfer_bytes += 400000000;
    t += PERF_WINDOW_MS;
    at(t);
    g_perf.xfer_bytes += 200000000;
    t += PERF_WINDOW_MS;
    at(t);
    check(perf_status(json, sizeof json, t) > 0 && field(json, "secs") == 6 && field(json, "rx_mb_s") > 166.6 &&
              field(json, "rx_mb_s") < 166.8,
          "the stretch grows with each busy window");
    check(g_says == 0, "nothing said while it runs");
    /* a call before the window is up changes nothing */
    at(t + 10);
    /* idle again */
    t += PERF_WINDOW_MS;
    at(t);
    check(g_says == 2 && strstr(g_said[0], "busy stretch: 6 s at 167 MB/s in") != NULL && strstr(g_said[1], "USB:") != NULL,
          "its end is said in the log, on two lines");
    t += 5000;
    /* it ended with its last busy window, one idle window and 5 s ago */
    check(perf_status(json, sizeof json, t) > 0 && field(json, "secs") == 6 && field(json, "ago_s") == 7,
          "after it ended the status still shows it, and how long ago");
    t += PERF_WINDOW_MS;
    at(t);
    check(g_says == 2, "an idle stretch after it says nothing more");
}

int main(void) {
    test_summary();
    test_keeper();
    printf("%s (%d failed)\n", failures ? "FAILED" : "ok", failures);
    return failures ? 1 : 0;
}
