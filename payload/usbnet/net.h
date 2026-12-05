/* SPDX-License-Identifier: GPL-3.0-or-later
 * Adapted from tom-ps5-usbnet (https://github.com/wujiezero/tom-ps5-usbnet, GPL-3.0-or-later),
 * include/net.h, for PS5Upload's USB adapter daemon (payload/usbnet/README.md).
 *
 * lwIP on top of the adapter's bulk link: one Ethernet netif, an address from DHCP (link-local when
 * no server answers) or a static one. Kept apart from the USB headers, whose socket types are not
 * lwIP's. Host-built for payload/tests/usbnet_dhcp_selftest.c with a fake link. */
#ifndef USBN_NET_H
#define USBN_NET_H

#include "frame.h"
#include "huge_watch.h"

#include <stdint.h>

struct net_lease {
    char ip[16], mask[16], gateway[16], server[16];
    const char *source; /* "dhcp", "link-local", "static" or NULL */
    unsigned long lease_seconds;
};

/* Where lwIP's frames go. reserve returns room for MAX_FRAME bytes (the largest frame that may
 * go out, with large packets) or NULL, and what it returned must go to commit. */
struct link_ops {
    uint8_t *(*reserve)(void);
    void (*commit)(size_t length);
};

struct net_counts {
    unsigned long long rx_frames, tx_frames, rx_bytes, tx_bytes, rx_drops, tx_drops;
    /* Large packets: frames dropped for being larger than the MTU allows, and frames whose TCP or
     * UDP checksum the chip had checked, so that lwIP did not check it again. Both stay 0 with
     * large packets off. Every other received frame was verified in software. */
    unsigned long long rx_oversize, rx_csum_chip;
    /* Received frames that went into one buffer of the large-frame pool, and those that took more
     * than one of lwIP's own buffers (#986). */
    unsigned long long rx_whole, rx_chained;
};

/* Large packets (PS5Upload; off unless asked for, before net_start): the interface's MTU is
 * LARGE_MTU instead of 1500, received frames larger than that allows are dropped and counted, and
 * a frame the chip vouches for (frame.csum) skips lwIP's TCP/UDP checksum; its IPv4 header is
 * still verified here. */
void net_set_large(int on);
/* The same with the MTU named (#986): 1500 (off), LARGE_MTU or HUGE_MTU, and the largest frame
 * that may go out (`tx_frame_max`, at most mtu + 14): a chip whose bulk OUT transfers are smaller
 * than one frame of the MTU still receives at the full size, and TCP is told to send no more than
 * goes out (net.c's segment size hook). */
void net_set_mtu(unsigned mtu, size_t tx_frame_max);
/* The interface's MTU: 1500, LARGE_MTU or HUGE_MTU. */
int net_mtu(void);
/* 16K packets (huge_watch.h): what arrived says about them, and the fall back to 9000 for the rest
 * of the session (new connections; net_mtu then says LARGE_MTU). */
enum huge_verdict net_huge_verdict(void);
void net_huge_fall_back(void);
/* Large frames in one buffer each (#986; before net_start, with large packets): a pool of
 * NET_BIG_POOL bytes of buffers one frame of the MTU long, so a 9014-byte frame is one buffer and
 * one copy instead of six chained 1600-byte ones. When the pool is empty (or could not be had), a
 * frame is chained from lwIP's own buffers as before. 0 if the pool is there or not asked for. */
#define NET_BIG_POOL (4 * 1024 * 1024)
void net_set_big_pool(int on);
/* How many buffers the pool has (0: none). */
int net_big_buffers(void);
int net_start(const uint8_t mac[6], const struct link_ops *link);
/* Frames from the adapter, in order. Called from the receive thread. */
void net_frames(const struct frame *frames, int count);
void net_link(int up);
/* Brings the interface up and starts asking for an address, with or without a link (DHCP waits
 * for one). A static ip ("" or NULL: DHCP) is set at once. */
int net_up(const char *ip, const char *mask, const char *gateway);
/* The address the interface has now. 0 if there is one. */
int net_address(struct net_lease *lease);
void net_counts(struct net_counts *out);
/* DHCP released, the interface down. */
void net_stop(void);

#endif
