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
/* Receive transfer sizes (#986): every receive buffer comes out of one pool of VND_MAX_RX of
 * VND_RX_BYTES (1.5 MiB, as before), so a larger transfer means fewer of them and memory stays
 * what it was: 32 of 48 KiB, 24 of 64, 16 of 96, 12 of 128. The chip's early size follows the
 * transfer size (vendor_regs.c). 48 KiB is Linux's and Realtek's own size for the RTL8156B and
 * RTL8159 (32 KiB of aggregate on the RTL8157); larger ones are the user's choice. */
#define VND_RX_POOL (VND_MAX_RX * VND_RX_BYTES)
/* "Maximum speed" (#986, experimental, off unless chosen): a pool of its own, allocated at the start
 * (the usual one when that fails), with VND_RX_DEEP_DEPTH transfers waiting for the chip. The
 * tester's RTL8159 at 128 KiB (12 buffers, 8 waiting) ran out of free buffers 9450 times a second
 * and had no transfer waiting 310 times a second, so the chip dropped 0.34% of frames; with 32
 * buffers there are 16 for lwIP to work through while 16 wait for the chip. */
#define VND_RX_DEEP_POOL (VND_MAX_RX * VND_RX_MAX_KIB * 1024)
#define VND_RX_DEEP_DEPTH 16
#define VND_RX_MIN_KIB 32
#define VND_RX_MAX_KIB 128
#define VND_TX_BYTES (60 * 1024)
#define VND_LINUX_TX_BYTES (16 * 1024)   /* agg_buf_sz */
#define VND_MIN_TX 4096
#define VND_MIN_EARLY 8                 /* KiB */
#define VND_MAX_EARLY VND_RX_MAX_KIB
#define VND_LINUX_COALESCE 15           /* microseconds */

struct vnd_settings {
    int rx_depth, queue, tx_bytes;
};

struct vnd_hooks {
    void (*frames)(const struct frame *frames, int count);
};

/* How received transfers reach lwIP (#986). VND_RX_CLASSIC: as up to 13.0.19, one thread reaps a
 * transfer, hands its frames to lwIP and only then starts it again. VND_RX_PIPELINED (the default):
 * the USB thread starts a transfer again at once with a free buffer from the pool and queues the
 * filled one for a second thread that hands it to lwIP, so lwIP's work no longer keeps transfers
 * from the chip, and the two run on two cores. Order is kept: one queue, one consumer. */
enum vnd_rx_mode { VND_RX_CLASSIC = 0, VND_RX_PIPELINED = 1 };

/* ---- the data path ---- */
/* Before vnd_open: the receive transfer size in KiB (0: VND_RX_BYTES; else VND_RX_MIN_KIB to
 * VND_RX_MAX_KIB, rounded to 16) and the mode. */
void vnd_set_rx(int kib, enum vnd_rx_mode mode);
/* Before vnd_open: "Maximum speed" on or off (pipelined only; see VND_RX_DEEP_POOL). */
void vnd_set_rx_deep(int on);
/* After vnd_open: whether it is in use (0 when not asked for, classic, or the memory was not there:
 * vnd_rx_why then says so), and the receive depth to serve with. */
int vnd_rx_deep(void);
int vnd_rx_serving_depth(void);
/* After vnd_open: what is in use. vnd_rx_kib may be VND_RX_BYTES / 1024 although more was asked
 * for, when the console's USB layer did not take the larger transfers; vnd_rx_why then says so. */
int vnd_rx_kib(void);
int vnd_rx_buffers(void);
enum vnd_rx_mode vnd_rx_mode(void);
const char *vnd_rx_why(void);
/* Pure: the number of receive buffers for transfers of `bytes` (the pool's share, at most
 * VND_MAX_RX), and the size asked for rounded into range (0 for the default). */
int vnd_rx_buffers_for(int bytes);
/* The same for a pool of `pool` bytes, and how many receive endpoints a run opens: one per buffer,
 * except "Maximum speed", which needs only as many as wait for the chip. */
int vnd_rx_buffers_in(size_t pool, int bytes);
int vnd_rx_endpoints_for(int buffers, int deep);
int vnd_rx_kib_clamp(int kib);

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
/* Large packets (PS5Upload; off unless asked for, before vnd_start): frames of up to `frame_max`
 * bytes go out (MAX_FRAME when off), and received frames carry what the chip says of their
 * checksums. */
void vnd_set_large(int on, size_t frame_max);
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

/* The receive transfer size a run asks for (KiB; 0: the chip's own, as up to 13.0.21), from the
 * setting (usbnet_proto.h): the previous receive method always the chip's own; a size chosen by hand
 * kept (48 is the chip's own); otherwise 128 KiB on the RTL8157 and RTL8159 (#986: a tester's
 * RTL8159 went from about 260 to 350 MB/s with it) and with "Maximum speed", else the chip's own.
 * A console that refuses the larger transfers falls back to the chip's own (vnd_open). */
static inline int vnd_auto_rx_kib(enum rtl_chip chip, int asked, int classic, int deep)
{
    if (classic) return 0;
    if (asked) return asked == VND_RX_BYTES / 1024 ? 0 : asked;
    return chip == RTL_8157 || chip == RTL_8159 || deep ? VND_RX_MAX_KIB : 0;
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
/* The MTU large packets ask for (LARGE_MTU unless set to HUGE_MTU; before the bring-up), and the
 * one in use after it (1500 without large packets). HUGE_MTU is taken on the RTL8157 and RTL8159
 * only; on the RTL8156B it stays LARGE_MTU and vnd_regs_large_why says so. */
void vnd_regs_want_mtu(unsigned mtu);
unsigned vnd_regs_mtu(void);
/* Why the MTU in use is smaller than the one asked for, with large packets in use ("" else). */
const char *vnd_regs_mtu_why(void);
/* The receive transfer size in KiB the chip's early size is set for (before the bring-up: what
 * vnd_set_rx asks; after it, vnd_regs_set_rx_kib writes it again, for a console that did not take
 * the larger transfers). 0 or -1. */
void vnd_regs_want_rx_kib(int kib);
int vnd_regs_set_rx_kib(int kib);
/* The early size the chip is given for transfers of `kib` KiB and frames of `mtu` (pure). */
unsigned vnd_regs_early_size(enum rtl_chip chip, int kib, unsigned mtu);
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
