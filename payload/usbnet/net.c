/* SPDX-License-Identifier: GPL-3.0-or-later
 * Adapted from tom-ps5-usbnet (https://github.com/wujiezero/tom-ps5-usbnet, GPL-3.0-or-later),
 * src/net.c, for PS5Upload's USB adapter daemon (payload/usbnet/README.md).
 *
 * See net.h. The receive thread holds the core lock while it feeds frames in, which is what
 * tcpip_input would do one frame at a time with LWIP_TCPIP_CORE_LOCKING_INPUT, without taking the
 * lock per frame. PS5Upload: no web server here (fwd.c serves), a static address, and counters. */
#include "net.h"

#include "rtl.h"

#include "lwip/autoip.h"
#include "lwip/dhcp.h"
#include "lwip/etharp.h"
#include "lwip/ip4_addr.h"
#include "lwip/netif.h"
#include "lwip/prot/dhcp.h"
#include "lwip/tcpip.h"
#include "netif/ethernet.h"

#include <stdlib.h>
#include <string.h>

#define RELEASE_FLUSH_MS 200

unsigned char *usbn_net_heap;

static struct netif g_netif;
static struct link_ops g_link;
static uint8_t g_mac[6];
static int g_up, g_static;
static struct net_counts g_counts; /* rx under the core lock; tx under it too (lwIP outputs there) */
/* Large packets: set before net_start, read-only after. g_frame_max is the largest frame taken in,
 * g_tx_frame_max the largest that may go out. */
static int g_large;
static u16_t g_mtu = 1500;
static size_t g_frame_max = MAX_FRAME, g_tx_frame_max = MAX_FRAME;
/* 16K packets' safety net (huge_watch.h): fed under the core lock. */
static struct huge_watch g_huge;

/* The large-frame pool (net.h): buffers one frame long, each a custom pbuf that goes back to the
 * free list when lwIP frees it, from whichever thread (lwIP's own lock guards the list). */
struct big_buf {
    struct pbuf_custom pc; /* first: lwIP hands this back as the pbuf */
    struct big_buf *next;
    u8_t data[];
};
static int g_big_wanted;
static unsigned char *g_big_mem;
static struct big_buf *g_big_free;
static size_t g_big_stride;
static u16_t g_big_cap;
static int g_big_count;

void net_set_mtu(unsigned mtu, size_t tx_frame_max)
{
    g_large = mtu > 1500;
    g_mtu = (u16_t)(g_large ? mtu : 1500);
    g_frame_max = g_large ? (size_t)g_mtu + 14 : MAX_FRAME;
    g_tx_frame_max = tx_frame_max && tx_frame_max < g_frame_max ? tx_frame_max : g_frame_max;
    huge_watch_arm(&g_huge, g_mtu > LARGE_MTU);
}

enum huge_verdict net_huge_verdict(void)
{
    enum huge_verdict v;

    LOCK_TCPIP_CORE();
    v = huge_watch_verdict(&g_huge);
    UNLOCK_TCPIP_CORE();
    return v;
}

void net_huge_fall_back(void)
{
    LOCK_TCPIP_CORE();
    huge_watch_arm(&g_huge, 0);
    /* New connections offer and accept 9000's segment size from now on; the receive side still
     * takes a larger frame should one come, and connections already open keep what they agreed. */
    g_mtu = LARGE_MTU;
    if (g_tx_frame_max > LARGE_FRAME) g_tx_frame_max = LARGE_FRAME;
    g_netif.mtu = LARGE_MTU;
    UNLOCK_TCPIP_CORE();
}

void net_set_large(int on)
{
    net_set_mtu(on ? LARGE_MTU : 1500, on ? LARGE_FRAME : MAX_FRAME);
}

int net_mtu(void)
{
    return g_mtu;
}

void net_set_big_pool(int on)
{
    g_big_wanted = on != 0;
}

int net_big_buffers(void)
{
    return g_big_count;
}

static void big_free(struct pbuf *p)
{
    struct big_buf *b = (struct big_buf *)p;
    SYS_ARCH_DECL_PROTECT(old);

    SYS_ARCH_PROTECT(old);
    b->next = g_big_free;
    g_big_free = b;
    SYS_ARCH_UNPROTECT(old);
}

static struct pbuf *big_alloc(u16_t len)
{
    struct big_buf *b;
    SYS_ARCH_DECL_PROTECT(old);

    if (len > g_big_cap) return NULL;
    SYS_ARCH_PROTECT(old);
    b = g_big_free;
    if (b) g_big_free = b->next;
    SYS_ARCH_UNPROTECT(old);
    if (!b) return NULL;
    b->pc.custom_free_function = big_free;
    return pbuf_alloced_custom(PBUF_RAW, len, PBUF_POOL, &b->pc, b->data, g_big_cap);
}

/* Once, at net_start: a frame of the MTU with a VLAN tag's four bytes fits each buffer. A refusal
 * leaves the pool empty and every frame chained as before. */
static void big_pool_make(void)
{
    size_t i;

    if (!g_big_wanted || !g_large || g_big_mem) return;
    g_big_cap = (u16_t)((g_frame_max + 4 + 63) & ~(size_t)63);
    g_big_stride = (sizeof(struct big_buf) + g_big_cap + 63) & ~(size_t)63;
    g_big_mem = malloc(NET_BIG_POOL + 64);
    if (!g_big_mem) return;
    for (i = 0; (i + 1) * g_big_stride <= NET_BIG_POOL; i++) {
        struct big_buf *b = (struct big_buf *)(void *)(((uintptr_t)g_big_mem + 63) / 64 * 64 + i * g_big_stride);

        b->next = g_big_free;
        g_big_free = b;
        g_big_count++;
    }
}

/* Whether the chip's word can stand in for lwIP's TCP/UDP checksum of this frame: the chip says it
 * checked that kind of packet and found it good, and the frame, read here, is that kind: plain
 * IPv4, whole (no fragment), with a length that fits the frame. Anything else is verified in
 * software as always. */
static int chip_vouches(const struct frame *f)
{
    const uint8_t *ip = f->data + 14;
    size_t header, total;

    if (!f->csum || f->len < 14 + 20) return 0;
    if (f->data[12] != 0x08 || f->data[13] != 0x00 || (ip[0] >> 4) != 4) return 0;
    header = (size_t)(ip[0] & 15) * 4;
    total = (size_t)ip[2] << 8 | ip[3];
    if (header < 20 || total < header || 14 + total > f->len) return 0;
    if (((unsigned)ip[6] << 8 | ip[7]) & 0x3fffu) return 0;
    if (ip[9] == 6) return (f->csum & RTL_CSUM_TCP) != 0;
    if (ip[9] == 17) return (f->csum & RTL_CSUM_UDP) != 0;
    return 0;
}

/* lwIP's LWIP_HOOK_TCP_INPACKET_PCB (lwipopts.h has why): limits the segment size option of an
 * arriving TCP segment to what the MTU carries, in place, before lwIP reads it. The options are
 * walked as tcp_parseopt walks them (they may continue in a second buffer, `opt2`), and nothing
 * else in them is touched. Always lets the segment through. Called under the core lock. */
int usbn_tcp_inpacket(int ahead, unsigned char *options, unsigned optlen, unsigned opt1len, unsigned char *opt2)
{
#define OPT(i) (*((!opt2 || (i) < opt1len) ? &options[(i)] : &opt2[(i) - opt1len]))
    unsigned limit = (unsigned)g_tx_frame_max - 14 - 40, i = 0;

    if (ahead) huge_watch_gap(&g_huge);
    while (i < optlen) {
        unsigned kind = OPT(i), length;

        i++;
        if (kind == 0) break;
        if (kind == 1) continue;
        if (i >= optlen) break;
        length = OPT(i);
        i++;
        if (kind == 2) {
            unsigned mss;

            if (length != 4 || i + 2 > optlen) break;
            mss = (unsigned)OPT(i) << 8 | OPT(i + 1);
            huge_watch_mss(&g_huge, mss);
            if (mss == 0 || mss > limit) {
                OPT(i) = (unsigned char)(limit >> 8);
                OPT(i + 1) = (unsigned char)limit;
            }
            i += 2;
            continue;
        }
        if (length < 2) break;
        i += length - 2;
    }
    return 0; /* ERR_OK */
#undef OPT
}

static err_t link_output(struct netif *netif, struct pbuf *packet)
{
    uint8_t *slot;

    (void)netif;
    if (packet->tot_len > g_tx_frame_max) return ERR_IF;
    slot = g_link.reserve();
    if (!slot) {
        g_counts.tx_drops++;
        return ERR_IF;
    }
    pbuf_copy_partial(packet, slot, packet->tot_len, 0);
    g_link.commit(packet->tot_len);
    g_counts.tx_frames++;
    g_counts.tx_bytes += packet->tot_len;
    return ERR_OK;
}

static err_t interface_init(struct netif *netif)
{
    netif->name[0] = 'u';
    netif->name[1] = 'e';
    netif->output = etharp_output;
    netif->linkoutput = link_output;
    netif->hwaddr_len = ETH_HWADDR_LEN;
    memcpy(netif->hwaddr, g_mac, ETH_HWADDR_LEN);
    netif->mtu = g_mtu;
    netif->flags = NETIF_FLAG_BROADCAST | NETIF_FLAG_ETHARP | NETIF_FLAG_ETHERNET;
    return ERR_OK;
}

static void core_ready(void *semaphore)
{
    sys_sem_signal(semaphore);
}

int net_start(const uint8_t mac[6], const struct link_ops *link)
{
    sys_sem_t ready;
    struct netif *added;

    memcpy(g_mac, mac, sizeof g_mac);
    g_link = *link;
    if (!usbn_net_heap) usbn_net_heap = malloc(MEM_SIZE + 4096);
    if (!usbn_net_heap || sys_sem_new(&ready, 0) != ERR_OK) return -1;
    big_pool_make();
    tcpip_init(core_ready, &ready);
    sys_sem_wait(&ready);
    sys_sem_free(&ready);
    LOCK_TCPIP_CORE();
    added = netif_add(&g_netif, IP4_ADDR_ANY4, IP4_ADDR_ANY4, IP4_ADDR_ANY4, NULL, interface_init, ethernet_input);
    if (added) netif_set_default(added);
    UNLOCK_TCPIP_CORE();
    return added ? 0 : -1;
}

void net_frames(const struct frame *frames, int count)
{
    int i;

    LOCK_TCPIP_CORE();
    for (i = 0; i < count; i++) {
        struct pbuf *packet;
        int vouched;

        if (!g_up) {
            g_counts.rx_drops++;
            continue;
        }
        /* Larger than the MTU allows (with a VLAN tag's four bytes, which the chip's own limit
         * also leaves room for): dropped here, never handed on. */
        if (g_large && frames[i].len > g_frame_max + 4) {
            g_counts.rx_oversize++;
            continue;
        }
        /* A large frame in one buffer of its own when the pool has one; else lwIP's buffers. */
        packet = g_big_count && frames[i].len > PBUF_POOL_BUFSIZE ? big_alloc((u16_t)frames[i].len) : NULL;
        if (packet) {
            g_counts.rx_whole++;
        } else {
            packet = pbuf_alloc(PBUF_RAW, (u16_t)frames[i].len, PBUF_POOL);
            if (!packet) {
                g_counts.rx_drops++;
                continue;
            }
            if (packet->next) g_counts.rx_chained++;
        }
        g_counts.rx_frames++;
        g_counts.rx_bytes += frames[i].len;
        huge_watch_frame(&g_huge, frames[i].len);
        /* The frame is taken in right here, under the core lock, so the switch covers this frame
         * and no other. Checksums lwIP makes for what it sends are not touched. */
        vouched = g_large && chip_vouches(&frames[i]);
        if (vouched) {
            g_counts.rx_csum_chip++;
            NETIF_SET_CHECKSUM_CTRL(&g_netif, NETIF_CHECKSUM_ENABLE_ALL & ~(NETIF_CHECKSUM_CHECK_TCP | NETIF_CHECKSUM_CHECK_UDP));
        }
        if (pbuf_take(packet, frames[i].data, (u16_t)frames[i].len) != ERR_OK || g_netif.input(packet, &g_netif) != ERR_OK)
            pbuf_free(packet);
        if (vouched) NETIF_SET_CHECKSUM_CTRL(&g_netif, NETIF_CHECKSUM_ENABLE_ALL);
    }
    UNLOCK_TCPIP_CORE();
}

void net_link(int up)
{
    LOCK_TCPIP_CORE();
    if (up) netif_set_link_up(&g_netif);
    else netif_set_link_down(&g_netif);
    UNLOCK_TCPIP_CORE();
}

static int parse(const char *text, ip4_addr_t *out)
{
    return text && text[0] && ip4addr_aton(text, out) ? 0 : -1;
}

int net_up(const char *ip, const char *mask, const char *gateway)
{
    ip4_addr_t a, m, g;
    int result = 0;

    LOCK_TCPIP_CORE();
    g_up = 1;
    dhcp_stop(&g_netif);
    autoip_stop(&g_netif);
    if (parse(ip, &a) == 0) {
        if (parse(mask, &m) != 0) IP4_ADDR(&m, 255, 255, 255, 0);
        if (parse(gateway, &g) != 0) ip4_addr_set_zero(&g);
        netif_set_addr(&g_netif, &a, &m, &g);
        g_static = 1;
        netif_set_up(&g_netif);
    } else {
        netif_set_addr(&g_netif, IP4_ADDR_ANY4, IP4_ADDR_ANY4, IP4_ADDR_ANY4);
        g_static = 0;
        netif_set_up(&g_netif);
        result = dhcp_start(&g_netif) == ERR_OK ? 0 : -1;
    }
    UNLOCK_TCPIP_CORE();
    return result;
}

int net_address(struct net_lease *lease)
{
    memset(lease, 0, sizeof *lease);
    LOCK_TCPIP_CORE();
    if (g_static && !ip4_addr_isany_val(*netif_ip4_addr(&g_netif))) {
        lease->source = "static";
    } else if (dhcp_supplied_address(&g_netif)) {
        const struct dhcp *dhcp = netif_dhcp_data(&g_netif);

        lease->source = "dhcp";
        lease->lease_seconds = dhcp->offered_t0_lease;
        ip4addr_ntoa_r(ip_2_ip4(&dhcp->server_ip_addr), lease->server, sizeof lease->server);
    } else if (autoip_supplied_address(&g_netif)) {
        lease->source = "link-local";
    }
    if (lease->source) {
        ip4addr_ntoa_r(netif_ip4_addr(&g_netif), lease->ip, sizeof lease->ip);
        ip4addr_ntoa_r(netif_ip4_netmask(&g_netif), lease->mask, sizeof lease->mask);
        ip4addr_ntoa_r(netif_ip4_gw(&g_netif), lease->gateway, sizeof lease->gateway);
    }
    UNLOCK_TCPIP_CORE();
    return lease->source ? 0 : -1;
}

void net_counts(struct net_counts *out)
{
    LOCK_TCPIP_CORE();
    *out = g_counts;
    UNLOCK_TCPIP_CORE();
}

void net_stop(void)
{
    LOCK_TCPIP_CORE();
    dhcp_release_and_stop(&g_netif);
    autoip_stop(&g_netif);
    UNLOCK_TCPIP_CORE();
    sys_msleep(RELEASE_FLUSH_MS);
    LOCK_TCPIP_CORE();
    g_up = 0;
    netif_set_down(&g_netif);
    UNLOCK_TCPIP_CORE();
}
