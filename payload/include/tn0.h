#ifndef PS5UPLOAD_TN0_H
#define PS5UPLOAD_TN0_H

/* tn0: a kernel tun for the tailnet node ("All ports", tailnet_node.c), on FW 13.20 with
 * Byepervisor-Reborn (which leaves kernel .text writable).
 *
 * The PS5 kernel has no tun, tap, bpf or divert. tn0 builds one from what it has:
 *   - an interface: a cloned loopback, lo1, holding the node's tailnet address with a /10, so the
 *     kernel routes 100.64.0.0/10 out of it (IFF_LOOPBACK cleared first, checksums in software);
 *   - outbound: lo1's if_output is pointed at a 4 KiB stub (tn0_stub.S) copied into an unused
 *     int3 run of kernel .text, through a retargeted CFI thunk. The stub queues each IPv4 packet
 *     in a ring; tn0_read drains it through syscall 241 (ffclock_getcounter, an ENOSYS stub on
 *     the PS5, its thunk retargeted to the stub's reader), batched and blocking;
 *   - inbound: tn0_inject sends the packet as-is (IP_HDRINCL, source = the peer) to our own
 *     address, which the kernel loops back through lo0 into its IP input.
 * Every socket on the console then sees tailnet peers as it sees LAN ones: any listening port is
 * reachable, subject to the node's inbound filter (tn_config.filter_inbound: the tailnet ACL and
 * the app's peer list for each new connection or flow).
 *
 * Nothing here runs without Byepervisor-Reborn's mark in kernel data and the exact kernel bytes
 * it expects (both thunks unpatched, syscall 241 the ENOSYS stub, the .text cave all int3): a
 * mismatch is a refusal, never a write. tn0_down undoes everything (thunks, if_output, cave, lo1).
 * A payload that died with tn0 up leaves it installed; the next tn0_up removes it first.
 *
 * Threads: tn0_up, tn0_down and tn0_set_addr from one thread at a time (tailnet_node.c, under its
 * lock); tn0_read from one reader thread, which must have returned before tn0_down; tn0_inject
 * from any thread while up. */

#include <stddef.h>
#include <stdint.h>

/* Why tn0 cannot run (tn0_check, tn0_up), for the app: */
enum {
    TN0_OK = 0,
    TN0_E_FW,      /* not a supported firmware (13.20 only) */
    TN0_E_HV,      /* Byepervisor-Reborn has not run since this boot */
    TN0_E_KERNEL,  /* the kernel is not as expected (patched by something else) */
    TN0_E_SYS,     /* a socket or interface call failed */
};
/* "fw", "hv", "kernel", "sys"; "" for TN0_OK. */
const char *tn0_code(int e);

/* Can tn0 come up on this console now? TN0_OK or why not. Reads kernel data only (never .text
 * before Byepervisor's mark is there: .text is execute-only under the hypervisor). */
int tn0_check(void);
/* Install (removing a left-over install first). TN0_OK, or why not with nothing changed. */
int tn0_up(void);
/* lo1's address (host order, /10); 0 removes it. 0 on success. */
int tn0_set_addr(uint32_t addr);
/* Wait up to timeout_us (0: no wait) for outbound packets and copy what is queued into buf as
 * records [u32 len (host order)][packet], each padded to 4 bytes. Bytes written (0: none), or -1. */
long tn0_read(uint8_t *buf, uint32_t cap, uint32_t timeout_us);
/* Hand one IPv4 packet from a peer (its destination our address) to the kernel. 0 or -1. */
int tn0_inject(const uint8_t *pkt, size_t len);
/* Packets queued by the stub and dropped by it (ring full, not IPv4) since tn0_up. */
void tn0_counters(uint64_t *queued, uint64_t *dropped);
/* Uninstall; no-op when not up. */
void tn0_down(void);
int tn0_is_up(void);

#endif
