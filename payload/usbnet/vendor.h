/* SPDX-License-Identifier: GPL-3.0-or-later
 * Adapted from tom-ps5-usbnet (https://github.com/wujiezero/tom-ps5-usbnet, GPL-3.0-or-later),
 * include/vendor.h, for PS5Upload's USB adapter daemon (payload/usbnet/README.md). */
#ifndef VENDOR_H
#define VENDOR_H
/* The vendor configuration of the RTL8159, the RTL8157 and the RTL8156B: what Linux's r8152 driver
 * does, without the PHY. vendor.c moves aggregated bulk transfers, vendor_regs.c sets
 * the chip up. */
#include "frame.h"
#include "rtl.h"

#define VND_MAX_RX 32                   /* bulk IN transfers that can be pending */
/* The receive depth that ran on consoles first (eight, the reference's). A depth above it falls back
 * if the console refuses one more (vnd_rx_depth_after_refusal). */
#define VND_RX_SAFE 8
/* The depth serving asks for (main.c): eight. 13.0.12 asked for all VND_MAX_RX; on the tester's
 * RTL8159 the ring then never ran dry, but the speed stayed the same, the chip still counted
 * missed frames, lwIP dropped frames for want of buffers, and uploads through the adapter ended
 * early several times as often (#986, third report). */
#define VND_RX_SERVING VND_RX_SAFE
#define VND_MAX_QUEUE 4                 /* bulk OUT transfers that can be in flight */
#define VND_RX_BYTES (48 * 1024)        /* Linux's rx_buf_sz for this chip */
#define VND_TX_BYTES (60 * 1024)
#define VND_LINUX_TX_BYTES (16 * 1024)   /* agg_buf_sz */
#define VND_MIN_TX 4096
#define VND_MIN_EARLY 8                 /* KiB */
#define VND_MAX_EARLY 48
#define VND_LINUX_COALESCE 15           /* microseconds */

struct vnd_settings {
    int rx_depth, queue, tx_bytes;
};

struct vnd_hooks {
    void (*frames)(const struct frame *frames, int count);
};

/* ---- the data path ---- */
/* Opens every transfer on these endpoints of the active configuration. */
int vnd_open(int fd, enum rtl_chip chip, unsigned bulk_in, unsigned bulk_out, const struct vnd_hooks *hooks);
int vnd_start(void);                    /* starts the receive thread */
void vnd_close(void);
void vnd_configure(const struct vnd_settings *settings);
int vnd_gone(void);
/* The transfer counters, for the status (PS5Upload). errors[] in the order out, in, start,
 * complete, scan. */
struct vnd_counts {
    unsigned long tx_done, rx_done, errors[5];
};
void vnd_counts(struct vnd_counts *out);
/* Large packets (PS5Upload; off unless asked for, before vnd_start): frames of up to LARGE_FRAME
 * bytes go out, and received frames carry what the chip says of their checksums. The number of
 * transfers in flight and their sizes do not change. */
void vnd_set_large(int on);
/* The largest bulk OUT transfer the console's USB layer gave (after vnd_open). */
int vnd_tx_limit(void);
/* Room for one frame of at most MAX_FRAME bytes (LARGE_FRAME with large packets), or NULL if
 * nothing could be sent in time. A pointer returned here must go to vnd_tx_commit. */
uint8_t *vnd_tx_reserve(void);
void vnd_tx_commit(size_t len);
/* Control requests and transfers never run at the same time. */
void vnd_lock(void);
void vnd_unlock(void);

/* The receive thread's next step (vendor.c), after a reap that took `taken` transfers. `ready` is
 * what the last poll answered. It naps before the next poll only when that poll said ready and the
 * reap after it found nothing, so a poll that stays ready cannot spin. A reap that took something
 * clears `ready`: once that burst is reaped, the thread polls straight away and wakes with the
 * next transfer. It used to nap after every burst, and a 50 µs nap takes about 160 µs on the
 * console (#986). */
enum vnd_rx_next { VND_RX_REAP, VND_RX_POLL, VND_RX_NAP_POLL };
static inline enum vnd_rx_next vnd_rx_next(int *ready, int taken)
{
    if (taken) {
        *ready = 0;
        return VND_RX_REAP;
    }
    return *ready > 0 ? VND_RX_NAP_POLL : VND_RX_POLL;
}

/* The receive depth to keep after the console refused a receive transfer, with `pending` still
 * waiting: a USB_FS_START that failed (pending: what it had taken) or a bulk IN that came back
 * failed (pending 0). Above VND_RX_SAFE, back to what was taken but never below VND_RX_SAFE; at or
 * below it the depth stays, since a failure there is not about how many are pending (#986). */
static inline int vnd_rx_depth_after_refusal(int depth, int pending)
{
    if (depth <= VND_RX_SAFE) return depth;
    if (pending <= VND_RX_SAFE) return VND_RX_SAFE;
    return pending < depth ? pending : depth - 1;
}

/* ---- the chip ---- */
/* `version` is PLA_TCR0's, as rtl_version_reply gives it. */
void vnd_regs_attach(int fd, enum rtl_chip chip, uint16_t version);
/* The fastest link the chip has: 10000, 5000 or 2500. */
unsigned vnd_regs_max_mbps(void);
/* PLA_TCR0's version, read before anything is written. 0 if it could not be read. */
uint16_t vnd_regs_read_version(int fd);
/* Whether the chip's address is `mac`. 1: yes, 0: no, -1: unreadable. */
int vnd_regs_address_matches(const uint8_t mac[6]);
/* The driver's bring-up without PHY, firmware or power writes. Stops at the first
 * failed request. */
int vnd_regs_bring_up(const uint8_t mac[6]);
/* Large packets (PS5Upload; off unless asked for after vnd_regs_attach and before the bring-up,
 * which then also sets the chip's sizes for LARGE_MTU). vnd_regs_large: whether the chip has
 * them now. If it did not take them the bring-up goes on with the sizes for 1500, and
 * vnd_regs_large_why says so ("" otherwise). */
void vnd_regs_want_large(int on);
int vnd_regs_large(void);
const char *vnd_regs_large_why(void);
/* Back to the sizes for 1500 after a bring-up with large packets, for `why` (a string that
 * stays). 0, or -1 if the chip kept its large sizes (it then only accepts more than is used). */
int vnd_regs_small_packets(const char *why);
/* The filter comes last, once bulk IN is pending. */
int vnd_regs_open_filter(void);
/* Says the chip's counters, then stops the MAC. Writes go only where bring-up already
 * wrote. */
void vnd_regs_stop(void);
/* PLA_PHYSTATUS; 0 if it could not be read. */
uint16_t vnd_regs_phy_status(void);
/* The same, telling a chip that did not answer from one without a link: -1 with errno
 * set, or with errno 0 if the reply was short. */
int vnd_regs_read_phy(uint16_t *status);
/* Whether the MAC still receives and transmits, as bring-up left it. A chip that reset
 * itself does not. 1: yes, 0: no, -1: unreadable. */
int vnd_regs_enabled(void);
int vnd_regs_mark_link(int up);
#endif
