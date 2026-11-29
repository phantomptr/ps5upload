/* The USB adapter daemon's chip bring-up on the host (payload/usbnet/vendor_regs.c as it is built
 * for the console, with tests/usbnet_host standing in for the console's USB headers): every control
 * request it makes goes to a fake chip here, a block of register bytes per side, and is written down.
 *
 * What this pins: the exact order and bytes of every register read and write of a whole run
 * (bring-up, the packet filter, the link mark, the stop) for each of the three chips, from two
 * different starting register contents. The expected values below were taken from the code as it
 * shipped in 13.0.6, before large packets existed, so "large packets off" can be shown to send the
 * chip byte for byte what it always got. Run with "dump" to print the requests themselves.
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
/* Writes to fail: from the n-th (from 1) write to this side and address on, `count` of them. */
static struct {
    int side;
    unsigned address, nth, count, seen;
} g_fail;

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
    g_reads = g_writes = 0;
    memset(&g_fail, 0, sizeof g_fail);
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
    unsigned length = q->wLength[0] | (unsigned)q->wLength[1] << 8, side = (index & 0x0100u) ? 1 : 0, i;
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
    if (g_fail.count && g_fail.side == (int)side) {
        /* the address a step names is the dword's plus the first enabled byte */
        for (i = 0; i < 4; i++)
            if (index & (1u << i)) break;
        if (address + i == g_fail.address && ++g_fail.seen >= g_fail.nth && g_fail.seen < g_fail.nth + g_fail.count) return -1;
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

int main(int argc, char **argv) {
    g_dump = argc > 1 && !strcmp(argv[1], "dump");
    test_default_is_unchanged();
    printf("%s (%d failed)\n", failures ? "FAILED" : "ok", failures);
    return failures ? 1 : 0;
}
