/* SPDX-License-Identifier: GPL-3.0-or-later
 * Adapted from tom-ps5-usbnet (https://github.com/wujiezero/tom-ps5-usbnet, GPL-3.0-or-later),
 * include/frame.h, for PS5Upload's USB adapter daemon (payload/usbnet/README.md). */
#ifndef FRAME_H
#define FRAME_H
#include <stddef.h>
#include <stdint.h>

#define MAX_FRAME 1514
/* Large packets (PS5Upload, off unless asked for): the usual jumbo size, which is what a PC's
 * "Jumbo Packet 9014" setting means. The chips take more (Linux allows them 16 KiB), but 9000 is
 * what PCs and switches agree on, and it stays under rtl.h's RTL_MAX_FRAME. */
#define LARGE_MTU 9000
#define LARGE_FRAME (LARGE_MTU + 14)

struct frame {
    const uint8_t *data;
    size_t len;
    unsigned csum; /* RTL_CSUM_* (rtl.h): what the chip vouches for; 0 unless large packets are on */
};
#endif
