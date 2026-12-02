/* SPDX-License-Identifier: GPL-3.0-or-later
 * Adapted from tom-ps5-usbnet (https://github.com/wujiezero/tom-ps5-usbnet, GPL-3.0-or-later),
 * include/frame.h, for PS5Upload's USB adapter daemon (payload/usbnet/README.md). */
#ifndef FRAME_H
#define FRAME_H
#include <stddef.h>
#include <stdint.h>

#define MAX_FRAME 1514
/* Large packets (PS5Upload, off unless asked for): the usual jumbo size, which is what a PC's
 * "Jumbo Packet 9014" setting means, and what PCs and switches agree on. */
#define LARGE_MTU 9000
#define LARGE_FRAME (LARGE_MTU + 14)
/* The largest the RTL8157 and RTL8159 take (#986, a choice next to large packets): Linux's and
 * Realtek's own drivers give these chips a receive size of 16 KiB, size_to_mtu(16 * 1024) = 16384
 * less a VLAN header and the FCS. TCP still uses the smaller of the two ends' segment sizes, so a PC
 * at 9014 keeps sending 9014-byte frames. */
#define HUGE_MTU 16362
#define HUGE_FRAME (HUGE_MTU + 14)

struct frame {
    const uint8_t *data;
    size_t len;
    unsigned csum; /* RTL_CSUM_* (rtl.h): what the chip vouches for; 0 unless large packets are on */
};
#endif
