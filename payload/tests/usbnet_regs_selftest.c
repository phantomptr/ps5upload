/* The USB adapter daemon's chip bring-up on the host (payload/usbnet/vendor_regs.c as it is built
 * for the console, with tests/usbnet_host standing in for the console's USB headers): every control
 * request it makes goes to a fake chip here, a block of register bytes per side, and is written down.
 *
 * What this pins: the exact order and bytes of every register read and write of a whole run
 * (bring-up, the packet filter, the link mark, the stop) for each of the three chips, from two
 * different starting register contents. The expected values below were taken from the code as it
 * shipped in 13.0.6, before large packets existed, so "large packets off" can be shown to send the
 * chip byte for byte what it always got. Run with "dump" to print the requests themselves.
 *
 * Then large packets on: the same run with five more writes in one place (the sizes Linux's r8152
 * derives from the MTU, for 9000), and what happens when the chip refuses them: the sizes for 1500
 * go back and the chip ends up exactly as without large packets.
 * Nothing here touches a USB device. */
#include "../usbnet/adapter.h"
#include "../usbnet/vendor.h"

#include <stdarg.h>
#include <stdio.h>
#include <string.h>

static int failures;
static void check(int ok, const char *label) {
    printf("  %s %s\n", ok ? "PASS" : "FAIL", label);
    if (!ok) failures++;
}

/* ---- the fake chip ---- */

#define PLA_CR 0xe813u
#define USB_ADV_CMD 0xd5dcu

static uint8_t g_regs[2][0x10000]; /* [0] the USB side, [1] the MAC (PLA) side */
static uint64_t g_hash_all, g_hash_writes;
static unsigned g_reads, g_writes;
static int g_dump;
/* The writes of the run, as text. */
#define LOG_MAX 256
static char g_log[LOG_MAX][40];
static unsigned g_log_n;
/* Writes to fail (the request fails) or to ignore (it succeeds and the register keeps its value):
 * from the n-th (from 1) write to this side and address on, `count` of them. */
static struct {
    int side, ignore;
    unsigned address, nth, count, seen;
} g_fail[2];

static void fnv(uint64_t *h, const char *s) {
    for (; *s; s++) {
        *h ^= (unsigned char)*s;
        *h *= 1099511628211ULL;
    }
}

static void chip_reset(int pattern) {
    unsigned side, a;
    for (side = 0; side < 2; side++)
        for (a = 0; a < 0x10000; a++) g_regs[side][a] = pattern ? (uint8_t)(a * 131u + (a >> 8) * 17u + side * 7u + 0x5au) : 0;
    g_hash_all = g_hash_writes = 1469598103934665603ULL;
    g_reads = g_writes = g_log_n = 0;
    memset(g_fail, 0, sizeof g_fail);
}

static void note(int write, const char *line) {
    fnv(&g_hash_all, line);
    if (write) fnv(&g_hash_writes, line);
    if (g_dump) fputs(line, stdout);
}

/* What the daemon's ioctl(USB_DO_REQUEST) reaches. */
static int chip_request(struct usb_ctl_request *r) {
    const struct usb_device_request *q = &r->ucr_request;
    unsigned address = q->wValue[0] | (unsigned)q->wValue[1] << 8, index = q->wIndex[0] | (unsigned)q->wIndex[1] << 8;
    unsigned length = q->wLength[0] | (unsigned)q->wLength[1] << 8, side = (index & 0x0100u) ? 1 : 0, i, k;
    uint8_t *data = r->ucr_data;
    char line[96];

    if (q->bRequest != 5 || address + length > 0x10000) return -1;
    if (q->bmRequestType == 0xc0) {
        memcpy(data, &g_regs[side][address], length);
        if (side == 0 && address <= USB_ADV_CMD && USB_ADV_CMD < address + length) data[USB_ADV_CMD - address] &= 0xfe; /* never busy */
        r->ucr_actlen = (uint16_t)length;
        g_reads++;
        snprintf(line, sizeof line, "R %s %04x %u\n", side ? "PLA" : "USB", address, length);
        note(0, line);
        return 0;
    }
    if (q->bmRequestType != 0x40 || length != 4) return -1;
    snprintf(line, sizeof line, "W %s %04x %04x %02x%02x%02x%02x\n", side ? "PLA" : "USB", address, index, data[0], data[1], data[2],
             data[3]);
    note(1, line);
    g_writes++;
    if (g_log_n < LOG_MAX) snprintf(g_log[g_log_n++], sizeof g_log[0], "%s", line);
    for (k = 0; k < 2; k++) {
        if (!g_fail[k].count || g_fail[k].side != (int)side) continue;
        /* the address a step names is the dword's plus the first enabled byte */
        for (i = 0; i < 4; i++)
            if (index & (1u << i)) break;
        if (address + i == g_fail[k].address && ++g_fail[k].seen >= g_fail[k].nth && g_fail[k].seen < g_fail[k].nth + g_fail[k].count)
            return g_fail[k].ignore ? 0 : -1;
    }
    for (i = 0; i < 4; i++)
        if (index & (1u << i)) g_regs[side][address + i] = data[i];
    if (side == 1) g_regs[1][PLA_CR] &= (uint8_t)~0x10u; /* the reset bit clears itself */
    return 0;
}

/* ---- what vendor_regs.c links against ---- */

int usbn_test_ioctl(int fd, unsigned long request, ...) {
    va_list ap;
    struct usb_ctl_request *r;
    (void)fd;
    va_start(ap, request);
    r = va_arg(ap, struct usb_ctl_request *);
    va_end(ap);
    return request == USB_DO_REQUEST ? chip_request(r) : -1;
}

int usbn_test_usleep(unsigned usec) {
    (void)usec;
    return 0;
}

int adapter_control_in(int fd, const uint8_t setup[8], uint8_t *data) {
    struct usb_ctl_request request;
    (void)fd;
    if (!(setup[0] & 0x80)) return -1;
    memset(&request, 0, sizeof request);
    memcpy(&request.ucr_request, setup, 8);
    request.ucr_data = data;
    request.ucr_flags = SHORT_XFER_OK;
    if (chip_request(&request) != 0) return -1;
    return request.ucr_actlen;
}

void vnd_lock(void) {}
void vnd_unlock(void) {}
void checkpoint(void) {}
void say(const char *fmt, ...) {
    if (g_dump) {
        va_list ap;
        va_start(ap, fmt);
        printf("# ");
        vprintf(fmt, ap);
        printf("\n");
        va_end(ap);
    }
}

/* ---- the runs ---- */

static const uint8_t g_mac[6] = {0x02, 0x00, 0x00, 0x00, 0x00, 0x01};
static const struct {
    enum rtl_chip chip;
    uint16_t version;
    const char *name;
} g_chips[3] = {{RTL_8156B, 0x7410, "RTL8156B"}, {RTL_8157, 0x1030, "RTL8157"}, {RTL_8159, 0x2020, "RTL8159"}};

/* A whole run as main.c makes it: bring-up, the filter, link up, the stop. */
static int whole_run(int c, int pattern) {
    int rc;
    chip_reset(pattern);
    if (g_dump) printf("## %s, registers start %s\n", g_chips[c].name, pattern ? "patterned" : "at zero");
    vnd_regs_attach(3, g_chips[c].chip, g_chips[c].version);
    rc = vnd_regs_bring_up(g_mac);
    if (rc == 0) {
        rc = vnd_regs_open_filter();
        vnd_regs_mark_link(1);
        vnd_regs_stop();
    }
    return rc;
}

/* The runs of 13.0.6 (large packets did not exist): every request, the writes alone, reads, writes. */
static const struct {
    uint64_t all, writes;
    unsigned n_reads, n_writes;
} g_before[3][2] = {
    {{0x5ecff83465de7378ULL, 0xd24b305c9254dc6eULL, 162, 45}, {0x1fa8e425fa0b850eULL, 0xbc51ed1ebf96096aULL, 219, 52}},
    {{0xcc130ff62a5ff562ULL, 0xc091a1854ca203e5ULL, 149, 40}, {0xe8dea982fcd2ecf8ULL, 0xb310fc9b56dbcfe8ULL, 209, 50}},
    {{0x92689dca51fbf348ULL, 0xceeab5a861a9b2dcULL, 150, 40}, {0x9d602b27acd5d8eaULL, 0xa02e7fcc7ebfcabdULL, 210, 50}},
};

static void test_default_is_unchanged(void) {
    int c, p;
    printf("large packets off: the chip gets what it always got\n");
    check(VND_RX_BYTES == 48 * 1024 && VND_TX_BYTES == 60 * 1024 && VND_LINUX_TX_BYTES == 16 * 1024 && VND_MAX_RX == 32 &&
              VND_MAX_QUEUE == 4 && MAX_FRAME == 1514,
          "transfer sizes and the frame size are the ones from before");
    for (c = 0; c < 3; c++)
        for (p = 0; p < 2; p++) {
            char label[128];
            int rc = whole_run(c, p);
            if (g_dump)
                printf("## -> {0x%016llxULL, 0x%016llxULL, %u, %u}\n", (unsigned long long)g_hash_all,
                       (unsigned long long)g_hash_writes, g_reads, g_writes);
            snprintf(label, sizeof label, "%s, registers %s: %u reads and %u writes, byte for byte", g_chips[c].name,
                     p ? "patterned" : "at zero", g_before[c][p].n_reads, g_before[c][p].n_writes);
            check(rc == 0 && g_hash_all == g_before[c][p].all && g_hash_writes == g_before[c][p].writes &&
                      g_reads == g_before[c][p].n_reads && g_writes == g_before[c][p].n_writes,
                  label);
        }
}

/* ---- large packets ---- */

#define PLA_RMS 0xc016u
#define PLA_RX_FIFO_FULL 0xc0a6u
#define PLA_RX_FIFO_EMPTY 0xc0aau
#define PLA_TXFIFO_FULL 0xe61au
#define USB_RX_EARLY_SIZE 0xd42eu

static unsigned reg16(int side, unsigned address) {
    return g_regs[side][address] | (unsigned)g_regs[side][address + 1] << 8;
}

/* Bring-up alone, with large packets asked for or not, and up to two writes made to fail. */
static int bring_up(int c, int large) {
    vnd_regs_attach(3, g_chips[c].chip, g_chips[c].version);
    if (large) vnd_regs_want_large(1);
    return vnd_regs_bring_up(g_mac);
}

static void fail_write(int slot, int side, unsigned address, unsigned nth, unsigned count, int ignore) {
    g_fail[slot].side = side;
    g_fail[slot].address = address;
    g_fail[slot].nth = nth;
    g_fail[slot].count = count;
    g_fail[slot].ignore = ignore;
    g_fail[slot].seen = 0;
}

static void test_large_packets(void) {
    /* (48 KiB, or 32 on the RTL8157, less 9022 + 32) in units of 8 on the RTL8156B and 16 on the others */
    static const unsigned early[3] = {(48 * 1024 - 9054) / 8, (32 * 1024 - 9054) / 16, (48 * 1024 - 9054) / 16};
    static uint8_t plain[2][0x10000];
    static char off_log[LOG_MAX][40];
    int c;

    printf("large packets on\n");
    for (c = 0; c < 3; c++) {
        char label[160];
        unsigned off_n, at, k;
        int rc, same;

        chip_reset(0);
        rc = bring_up(c, 0);
        memcpy(plain, g_regs, sizeof plain);
        memcpy(off_log, g_log, sizeof off_log);
        off_n = g_log_n;
        snprintf(label, sizeof label, "%s without: the sizes for 1500 (receive 1522, pause 512/1024, transmit 128)", g_chips[c].name);
        check(rc == 0 && !vnd_regs_large() && !vnd_regs_large_why()[0] && reg16(1, PLA_RMS) == 1522 &&
                  reg16(1, PLA_RX_FIFO_FULL) == 512 && reg16(1, PLA_RX_FIFO_EMPTY) == 1024 && reg16(1, PLA_TXFIFO_FULL) == 128,
              label);

        chip_reset(0);
        rc = bring_up(c, 1);
        snprintf(label, sizeof label, "%s with: receive 9022, pause 960/1472, transmit 576, early size %u", g_chips[c].name, early[c]);
        check(rc == 0 && vnd_regs_large() == 1 && !vnd_regs_large_why()[0] && reg16(1, PLA_RMS) == 9022 &&
                  reg16(1, PLA_RX_FIFO_FULL) == 960 && reg16(1, PLA_RX_FIFO_EMPTY) == 1472 && reg16(1, PLA_TXFIFO_FULL) == 576 &&
                  reg16(0, USB_RX_EARLY_SIZE) == early[c],
              label);
        /* The same writes in the same order, with five more in one place. */
        for (at = 0; at < off_n && !strcmp(off_log[at], g_log[at]); at++) {
        }
        same = g_log_n == off_n + 5;
        for (k = at; same && k < off_n; k++) same = !strcmp(off_log[k], g_log[k + 5]);
        same = same && !strncmp(g_log[at], "W PLA c014 ", 11) && !strncmp(g_log[at + 1], "W PLA c0a4 ", 11) &&
               !strncmp(g_log[at + 2], "W PLA c0a8 ", 11) && !strncmp(g_log[at + 3], "W PLA e618 ", 11) &&
               !strncmp(g_log[at + 4], "W USB d42c ", 11);
        /* ... before the MAC is enabled (FMC, 0xc0b4), and on the RTL8156B before its flow-control task restarts (0xd4e8). */
        same = same && at + 5 < g_log_n && !strncmp(g_log[at + 5], g_chips[c].chip == RTL_8156B ? "W USB d4e8 " : "W PLA c0b4 ", 11);
        snprintf(label, sizeof label, "%s with: every other write is the same, in the same order; the five come before the MAC is enabled",
                 g_chips[c].name);
        check(same, label);
        rc = vnd_regs_small_packets("test");
        snprintf(label, sizeof label, "%s: turned off again after bring-up, the registers are as without", g_chips[c].name);
        check(rc == 0 && !vnd_regs_large() && !strcmp(vnd_regs_large_why(), "test") && !memcmp(plain, g_regs, sizeof plain), label);

        chip_reset(0);
        fail_write(0, 1, PLA_RMS, 2, 1, 0); /* the table's write is the first */
        rc = bring_up(c, 1);
        snprintf(label, sizeof label, "%s: the first large size refused: bring-up goes on at 1500, registers as without", g_chips[c].name);
        check(rc == 0 && !vnd_regs_large() && vnd_regs_large_why()[0] && !memcmp(plain, g_regs, sizeof plain), label);

        chip_reset(0);
        fail_write(0, 0, USB_RX_EARLY_SIZE, 2, 1, 0);
        rc = bring_up(c, 1);
        snprintf(label, sizeof label, "%s: the last large size refused: the four before it are put back, registers as without", g_chips[c].name);
        check(rc == 0 && !vnd_regs_large() && vnd_regs_large_why()[0] && !memcmp(plain, g_regs, sizeof plain), label);

        chip_reset(0);
        fail_write(0, 1, PLA_RMS, 2, 1, 1);
        rc = bring_up(c, 1);
        snprintf(label, sizeof label, "%s: a chip that answers yes and keeps its receive size: the same", g_chips[c].name);
        check(rc == 0 && !vnd_regs_large() && vnd_regs_large_why()[0] && !memcmp(plain, g_regs, sizeof plain), label);

        /* A chip whose early size never reads back as written: large packets are refused, and the
         * sizes for 1500 are not held to a read-back, so it starts as it always did. */
        chip_reset(0);
        fail_write(0, 0, USB_RX_EARLY_SIZE, 1, 1000, 1);
        rc = bring_up(c, 0);
        {
            static uint8_t odd[2][0x10000];
            memcpy(odd, g_regs, sizeof odd);
            chip_reset(0);
            fail_write(0, 0, USB_RX_EARLY_SIZE, 1, 1000, 1);
            snprintf(label, sizeof label, "%s: an early size that never reads back: refused, and it starts as without", g_chips[c].name);
            check(rc == 0 && bring_up(c, 1) == 0 && !vnd_regs_large() && vnd_regs_large_why()[0] && !memcmp(odd, g_regs, sizeof odd), label);
        }

        chip_reset(0);
        fail_write(0, 1, PLA_RX_FIFO_EMPTY, 2, 1, 0);
        fail_write(1, 1, PLA_RMS, 3, 1, 0);
        rc = bring_up(c, 1);
        snprintf(label, sizeof label, "%s: the sizes for 1500 cannot be put back either: bring-up fails, as for any register", g_chips[c].name);
        check(rc != 0 && !vnd_regs_large(), label);
    }
}

/* ---- #986, fourth round: 16K packets and larger receive transfers ---- */

#define PLA_MTPS 0xe615u

static int bring_up_tuned(int c, int large, unsigned mtu, int kib) {
    vnd_regs_attach(3, g_chips[c].chip, g_chips[c].version);
    if (large) {
        vnd_regs_want_large(1);
        vnd_regs_want_mtu(mtu);
    }
    vnd_regs_want_rx_kib(kib);
    return vnd_regs_bring_up(g_mac);
}

static void test_tuning(void) {
    int c;
    printf("16K packets and larger receive transfers\n");
    check(vnd_regs_early_size(RTL_8159, 48, 9000) == (48 * 1024 - 9054) / 16 &&
              vnd_regs_early_size(RTL_8156B, 48, 9000) == (48 * 1024 - 9054) / 8 &&
              vnd_regs_early_size(RTL_8159, 128, 16362) == (128 * 1024 - 16416) / 16 &&
              vnd_regs_early_size(RTL_8157, 32, 1500) == (32 * 1024 - 1554) / 16 && vnd_regs_early_size(RTL_8159, 8, 16362) == 0,
          "the early size: the transfer less one frame and its descriptor, in the chip's units");
    for (c = 0; c < 3; c++) {
        char label[200];
        int rc, huge_chip = g_chips[c].chip != RTL_8156B;
        unsigned rms, mtps;

        chip_reset(0);
        rc = bring_up_tuned(c, 1, HUGE_MTU, 0);
        rms = reg16(1, PLA_RMS);
        mtps = g_regs[1][PLA_MTPS];
        if (huge_chip) {
            snprintf(label, sizeof label, "%s, 16K: receive 16384, MTPS 0xff (Realtek's), pause 1408/1920, early size for its own transfer",
                     g_chips[c].name);
            check(rc == 0 && vnd_regs_large() && vnd_regs_mtu() == HUGE_MTU && !vnd_regs_mtu_why()[0] && rms == 16384 && mtps == 0xff &&
                      reg16(1, PLA_RX_FIFO_FULL) == 1408 && reg16(1, PLA_RX_FIFO_EMPTY) == 1920 &&
                      reg16(0, USB_RX_EARLY_SIZE) == vnd_regs_early_size(g_chips[c].chip, g_chips[c].chip == RTL_8157 ? 32 : 48, HUGE_MTU),
                  label);
            rc = vnd_regs_small_packets("test");
            snprintf(label, sizeof label, "%s, 16K turned off again: 1522 and MTPS back to 12 KiB", g_chips[c].name);
            check(rc == 0 && reg16(1, PLA_RMS) == 1522 && g_regs[1][PLA_MTPS] == 12 * 1024 / 64 && vnd_regs_mtu() == 1500, label);

            chip_reset(0);
            fail_write(0, 1, PLA_RMS, 2, 1, 1); /* 16384 does not stick; 9022 does */
            rc = bring_up_tuned(c, 1, HUGE_MTU, 0);
            snprintf(label, sizeof label, "%s, 16K refused: 9000 instead, said, MTPS back to 12 KiB", g_chips[c].name);
            check(rc == 0 && vnd_regs_large() && vnd_regs_mtu() == LARGE_MTU && vnd_regs_mtu_why()[0] && reg16(1, PLA_RMS) == 9022 &&
                      g_regs[1][PLA_MTPS] == 12 * 1024 / 64,
                  label);
        } else {
            snprintf(label, sizeof label, "%s, 16K asked for: 9000, and the status says why", g_chips[c].name);
            check(rc == 0 && vnd_regs_large() && vnd_regs_mtu() == LARGE_MTU && vnd_regs_mtu_why()[0] && rms == 9022 && mtps != 0xff, label);
        }

        chip_reset(0);
        rc = bring_up_tuned(c, 1, LARGE_MTU, 128);
        snprintf(label, sizeof label, "%s, 128 KiB transfers with 9000: the early size for 128 KiB", g_chips[c].name);
        check(rc == 0 && reg16(0, USB_RX_EARLY_SIZE) == vnd_regs_early_size(g_chips[c].chip, 128, LARGE_MTU), label);
        rc = vnd_regs_set_rx_kib(0);
        snprintf(label, sizeof label, "%s: a console that took less: the chip's own early size again", g_chips[c].name);
        check(rc == 0 && reg16(0, USB_RX_EARLY_SIZE) == vnd_regs_early_size(g_chips[c].chip, g_chips[c].chip == RTL_8157 ? 32 : 48, LARGE_MTU),
              label);

        chip_reset(0);
        rc = bring_up_tuned(c, 0, LARGE_MTU, 96);
        snprintf(label, sizeof label, "%s, 96 KiB transfers at 1500: the early size for 96 KiB", g_chips[c].name);
        check(rc == 0 && reg16(0, USB_RX_EARLY_SIZE) == vnd_regs_early_size(g_chips[c].chip, 96, 1500), label);
    }
}

int main(int argc, char **argv) {
    g_dump = argc > 1 && !strcmp(argv[1], "dump");
    test_default_is_unchanged();
    test_large_packets();
    test_tuning();
    printf("%s (%d failed)\n", failures ? "FAILED" : "ok", failures);
    return failures ? 1 : 0;
}
