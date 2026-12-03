/* SPDX-License-Identifier: GPL-3.0-or-later
 * lwIP options for the USB adapter daemon (payload/usbnet/README.md). Taken from tom-ps5-usbnet's
 * include/lwipopts.h (https://github.com/wujiezero/tom-ps5-usbnet, GPL-3.0-or-later), whose values
 * reached ~3 Gbit/s of TCP on a PS5, with what this daemon does not use left out.
 *
 * A separate process from the helper, so this is a separate lwIP from the tailnet core's
 * (tailnet/lwip-port/lwipopts.h: NO_SYS, no Ethernet): the two never share a binary. Here lwIP runs
 * with its own tcpip thread (NO_SYS 0) and BSD-style sockets, Ethernet + ARP, DHCP with link-local
 * fallback, and buffers sized for a 10 GbE link. */
#ifndef USBN_LWIPOPTS_H
#define USBN_LWIPOPTS_H

#define NO_SYS 0
#define SYS_LIGHTWEIGHT_PROT 1
#define LWIP_TIMERS 1
#define LWIP_TCPIP_CORE_LOCKING 1
#define LWIP_COMPAT_SOCKETS 0
#define LWIP_POSIX_SOCKETS_IO_NAMES 0
#define LWIP_SOCKET 1
#define LWIP_NETCONN 1
#define LWIP_NETCONN_SEM_PER_THREAD 1
#define LWIP_NETCONN_FULLDUPLEX 1
#define LWIP_TCP_KEEPALIVE 1
#define SO_REUSE 1
#define LWIP_SOCKET_SELECT 1
#define LWIP_SOCKET_POLL 1
#define LWIP_SO_RCVTIMEO 1
#define LWIP_SO_SNDTIMEO 1
#define LWIP_SO_SNDRCVTIMEO_NONSTANDARD 0
#define LWIP_SO_LINGER 1
#define LWIP_TCP 1
#define LWIP_UDP 1  /* DHCP */
#define LWIP_RAW 0
#define LWIP_DNS 0
#define LWIP_DHCP 1
#define LWIP_AUTOIP 1 /* 169.254.x.y when no DHCP server answers */
#define LWIP_DHCP_AUTOIP_COOP 1
#define LWIP_DHCP_AUTOIP_COOP_TRIES 3
#define LWIP_IPV4 1
#define LWIP_IPV6 0
#define LWIP_ICMP 1 /* answers ping: a user can check the adapter's address from a PC */
#define LWIP_IGMP 0
#define LWIP_ARP 1
#define LWIP_ETHERNET 1
#define IP_FORWARD 0
#define IP_REASSEMBLY 0
#define IP_FRAG 0
#define LWIP_NETIF_LOOPBACK 0
#define LWIP_HAVE_LOOPIF 0
#define LWIP_SINGLE_NETIF 0

/* Memory. The heap is malloc'ed when the stack starts (net.c), so a refusal is a log line and a
 * "failed" state, not a daemon that does not load. */
#define MEM_ALIGNMENT 8
#define MEM_SIZE (16 * 1024 * 1024)
#define LWIP_RAM_HEAP_POINTER usbn_net_heap
extern unsigned char *usbn_net_heap;
#define MEMP_NUM_PBUF 512
#define MEMP_NUM_TCP_SEG 4096
#define PBUF_POOL_SIZE 4096
#define PBUF_POOL_BUFSIZE 1600
/* Two listeners (AVA1, Minion) and their connections: AVA1 opens up to 8 data lanes per session. */
#define MEMP_NUM_TCP_PCB 96
#define MEMP_NUM_TCP_PCB_LISTEN 8
#define MEMP_NUM_NETCONN 128
#define MEMP_NUM_SYS_TIMEOUT 16

/* TCP for a 10 GbE LAN: a 2 MiB window, so a stall of about 1.6 ms does not idle the link. */
/* TCP_MSS is only the ceiling: lwIP offers and uses the smaller of this and the interface's MTU
 * less 40 (TCP_CALCULATE_EFF_SEND_MSS, on by default), so with the MTU at 1500, where it stays
 * unless large packets are turned on (net.c), every segment is 1460 bytes at most, as it was when
 * this said 1460. With large packets the MTU is 9000 and the ceiling is what lets a segment be
 * 8960. Whatever the other end offers still wins when it is smaller (tested on the host:
 * payload/tests/usbnet_tcp_selftest.c).
 *
 * No buffer grows for it. A received frame goes into PBUF_POOL buffers of 1600 bytes, as many as
 * it needs (one for a 1514-byte frame, six for a 9014-byte one), so the pool is the same 4096
 * buffers (6.5 MB, static) either way and holds about 680 large frames. Sent data is in the 16 MiB
 * heap as before, bounded by TCP_SND_BUF per connection. */
/* #986: 16322 is what the 16K choice (frame.h HUGE_MTU) carries; with 1500 or 9000 lwIP still
 * offers and uses 1460 or 8960, the interface's MTU less 40, exactly as before. */
#define TCP_MSS (16362 - 40)
/* The large-frame pool's buffers are custom pbufs (net.c; #986). */
#define LWIP_SUPPORT_CUSTOM_PBUF 1
/* One place in lwIP takes the other end's segment size with only TCP_MSS as its limit, not the
 * MTU: tcp_parseopt, which also runs for a SYN that arrives a second time on a connection being
 * opened (the first SYN goes through tcp_eff_send_mss, a repeated one does not). With the ceiling
 * at 1460 that could not exceed what a 1500 MTU carries; with 8960 it could, and such a connection
 * would then try to send segments that never leave. net.c's hook, called by tcp_input before it
 * hands a segment on, writes the MTU's limit into a larger (or zero) segment size option, so
 * lwIP never reads more than the interface can send: 1460 unless large packets are on, exactly
 * the old ceiling. */
/* `ahead` (#986, 16K packets' safety net, huge_watch.h): a segment of an open connection that
 * starts past the next byte expected, so something before it went missing. A listening pcb is
 * never ESTABLISHED, so its smaller struct is never read as a full one; tcp_input has put the
 * header's sequence number in host order by then. */
#define LWIP_HOOK_TCP_INPACKET_PCB(pcb, hdr, optlen, opt1len, opt2, p)                                       \
    usbn_tcp_inpacket((pcb)->state == ESTABLISHED &&                                                    \
                          (s32_t)((hdr)->seqno - ((struct tcp_pcb *)(pcb))->rcv_nxt) > 0,                \
                      (unsigned char *)(hdr) + 20, (optlen), (opt1len), (opt2))
int usbn_tcp_inpacket(int ahead, unsigned char *options, unsigned optlen, unsigned opt1len, unsigned char *opt2);
/* lwIP's default is four of TCP_MSS; kept at what that was with 1460. */
#define TCP_WND_UPDATE_THRESHOLD (4 * 1460)
#define LWIP_WND_SCALE 1
#define TCP_RCV_SCALE 6
#define TCP_WND (2 * 1024 * 1024)
#define TCP_SND_BUF (2 * 1024 * 1024)
#define TCP_SND_QUEUELEN 4096
#define TCP_SNDLOWAT (32 * 1024)
#define TCP_LISTEN_BACKLOG 1
/* Upstream's timers lose a segment for 1.5 s at best; these bottom out at three 100 ms ticks. */
#define TCP_TMR_INTERVAL 50
#define LWIP_TCP_RTO_TIME 1000
#define LWIP_TCP_SACK_OUT 1
#define LWIP_CHECKSUM_ON_COPY 1
/* lwIP's own build-time checks include one from the days of a 16-bit send buffer: TCP_SNDLOWAT at
 * least four of TCP_MSS under 65535. With the ceiling at 8960 that would mean lowering
 * TCP_SNDLOWAT, which changes when a socket counts as writable for everyone, large packets or not.
 * The send buffer here is 2 MiB, so what the check guards (a socket that can never report room)
 * cannot happen: tcp_sndbuf() reads 65535 whenever that much is free, above TCP_SNDLOWAT. lwIP
 * only lets its TCP checks be waived together, so the rest are repeated here. */
#define LWIP_DISABLE_TCP_SANITY_CHECKS 1
#if MEMP_NUM_TCP_SEG < TCP_SND_QUEUELEN || TCP_SND_BUF < (2 * TCP_MSS) || TCP_SND_QUEUELEN < (2 * (TCP_SND_BUF / TCP_MSS)) || \
    TCP_SNDLOWAT >= TCP_SND_BUF || TCP_MSS >= ((16 * 1024) - 1) || TCP_SNDLOWAT >= (0xFFFF - TCP_MSS) || \
    TCP_SNDLOWAT >= (0xFFFF - (4 * 1460)) || TCP_WND < TCP_MSS || PBUF_POOL_BUFSIZE <= 128 || \
    TCP_WND > (PBUF_POOL_SIZE * (PBUF_POOL_BUFSIZE - 128))
#error "usbnet lwipopts.h: a TCP size no longer fits the others (see lwIP's init.c sanity checks)"
#endif
#define TCPIP_MBOX_SIZE 256
/* Every queued frame holds one of these; lwIP's default of 8 drops a burst before TCP sees it. */
#define MEMP_NUM_TCPIP_MSG_INPKT TCPIP_MBOX_SIZE
#define DEFAULT_TCP_RECVMBOX_SIZE 4096
#define DEFAULT_ACCEPTMBOX_SIZE 32
#define DEFAULT_THREAD_STACKSIZE 0
#define TCPIP_THREAD_STACKSIZE 0
#define TCPIP_THREAD_PRIO 0

#define LWIP_STATS 1 /* the status's drop counters */
#define LWIP_STATS_DISPLAY 0
#define MIB2_STATS 1
#define SYS_STATS 0
/* LWIP_PROVIDE_ERRNO must remain undefined: upstream tests it with #ifdef. */
#define LWIP_ERRNO_STDINCLUDE 1
#define LWIP_SOCKET_OFFSET 0
/* Per-interface checksum switches, all on from netif_add: every checksum is made and verified in
 * software, as with 0. Only with large packets on does net.c turn the TCP/UDP verification off
 * for the length of one frame the chip has already checked. */
#define LWIP_CHECKSUM_CTRL_PER_NETIF 1
#define LWIP_DONT_PROVIDE_BYTEORDER_FUNCTIONS 0
#define LWIP_RAND() usbn_port_rand()
unsigned int usbn_port_rand(void);

#endif
