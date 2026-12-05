/* The helper <-> USB adapter daemon contract (payload/usbnet/, ps5u-usbnet.elf). EXPERIMENTAL.
 *
 * A supported USB 2.5G/5G/10G Ethernet adapter (Realtek RTL8156B 0bda:8156, RTL8157 0bda:8157,
 * RTL8159 0bda:815a) is driven from user space by a separate process, like the SMB daemon and the
 * keyboard & mouse companion: a fault in a USB driver or a TCP/IP stack ends that process, never
 * the helper. The console's own kernel cannot use the adapter, so the daemon runs its own lwIP stack
 * on it, gets an address (DHCP, link-local, or the static one the helper hands it), and joins TCP
 * connections that arrive on that address to the same port on 127.0.0.1, where the helper listens:
 * AVA1 transfers (9120) always, Minion (9180) only while Minion's LAN access is on. The console's
 * own network is never touched; everything keeps working there whether the adapter works or not.
 *
 * The helper finds the adapter (usbnet.c: the /dev/ugen nodes' device descriptors, nothing else),
 * launches the daemon through the console's ELF loader (:9021), and talks to it over loopback:
 * one connection per request, one JSON object and '\n' each way, every request carrying "key" (the
 * hex secret from USBNET_KEY_PATH, 0600, written by the helper). The key file's third line is what
 * the helper asks of that run of the daemon, read once before the adapter is brought up:
 * USBNET_LAUNCH_LARGE for large packets (experimental, off unless the user turns it on), nothing
 * otherwise. The chip's sizes are set during bring-up, before any config op could arrive, so a
 * change of that setting is a new run: the helper stops the daemon and starts it again. Ops:
 *
 *   {"key","op":"ping"}    -> {"ok":true,"elf":"<id>","pid":N}
 *   {"key","op":"status"}  -> USBNET status (below)
 *   {"key","op":"config","minion":0|1,"ip":"a.b.c.d","mask":"…","gateway":"…"}  -> {"ok":true}
 *                             ip "" = DHCP (link-local when no DHCP server answers)
 *   {"key","op":"quit"}    -> {"ok":true}, then a clean stop (MAC stopped, USB transfers closed,
 *                             the adapter's configuration put back)
 *
 * Status: {"ok":true,"elf","pid","state","why","chip","usb_id","chip_version","max_mbps",
 *          "link_mbps","ip","mask","gateway","source","lease_s","uptime_s","link_changes",
 *          "rx_frames","tx_frames","rx_bytes","tx_bytes","rx_drops",
 *          "mtu","large_wanted","large_packets","large_why",
 *          "rx_too_large","rx_csum_chip","rx_csum_soft",
 *          "tuning","rx_mode","rx_kib","rx_buffers","big_buffers","rx_whole","rx_chained","rx_why","mtu_why",
 *          "usb_errors":{"out","in","start","complete","scan"},"perf":{…}|absent,
 *          "forwards":[{"port","listening","links","bytes"}]}
 * mtu is the adapter interface's (0 until bring-up decided it, then 1500, or 9000 with large
 * packets); large_wanted is what this run was started with, large_packets whether they are in use,
 * large_why why not when they were asked for and are not ("" otherwise). rx_too_large counts
 * received frames dropped for being larger than the MTU allows, rx_csum_chip frames whose TCP/UDP
 * checksum the chip had checked (large packets only), rx_csum_soft the frames verified in software.
 * state: USBNET_ST_* names below. The daemon also exits by itself when no helper has asked
 * anything for USBNET_HELPER_SILENT_S (an orphan never outlives its helper by long). */
#ifndef PS5UPLOAD_USBNET_PROTO_H
#define PS5UPLOAD_USBNET_PROTO_H

#define USBNET_PORT 9185
#define USBNET_NAME "ps5u-usbnet" /* never "ps5upload…": the helper's own-instance sweep kills that */
#ifndef USBNET_DIR
#define USBNET_DIR "/data/ps5upload/usbnet"
#endif
#define USBNET_KEY_PATH USBNET_DIR "/daemon.key"
#define USBNET_LOG_PATH USBNET_DIR "/usbnet.log"
#define USBNET_PID_PATH USBNET_DIR "/usbnet.pid"
/* The helper's setting: "off" in this file turns the feature off; "ip a.b.c.d mask gateway" asks for a
 * static address (an isolated switch with no DHCP server). Absent: on, DHCP. */
#define USBNET_SETTINGS_PATH USBNET_DIR "/settings"
/* Large packets (experimental): this file exists while the setting is on. A file of its own, so a
 * helper from before the setting reads its settings file as it always did. */
#define USBNET_LARGE_PATH USBNET_DIR "/large-packets"
#define USBNET_LAUNCH_LARGE "large"
/* Receive tuning (#986, experimental): this file holds the words below, one line, while any of
 * them is chosen; no file is the default (pipelined receive, the automatic transfer size, 9000
 * with large packets). The helper passes them on in the key file's third line after "large" (or
 * alone), so a change is a new run, like large packets.
 *   USBNET_LAUNCH_HUGE     large packets at 16K (frame.h HUGE_MTU) instead of 9000; RTL8157/8159
 *   USBNET_LAUNCH_CLASSIC  the receive path exactly as up to 13.0.19 (the kill switch): one
 *                          thread, lwIP's own buffers, the chip's own transfer size
 *   USBNET_LAUNCH_RX_KIB   "rx_kib=N": receive transfers of N KiB (48, 64, 96 or 128). Without it
 *                          the size is automatic: 128 KiB on the RTL8157 and RTL8159 since 13.0.22
 *                          (#986: about 350 MB/s against 260 at 48 KiB on a tester's RTL8159), the
 *                          chip's own 48 KiB on the RTL8156B. 48 is the old size, chosen by hand.
 *   USBNET_LAUNCH_DEEP     "Maximum speed" (#986, experimental): more receive buffers (4 MiB) and
 *                          16 transfers waiting for the chip instead of 8, with 128 KiB transfers
 *                          unless a size is chosen; back to the usual ones by itself if the
 *                          console refuses them or the memory is not there */
#define USBNET_TUNING_PATH USBNET_DIR "/tuning"
#define USBNET_LAUNCH_HUGE "mtu16k"
#define USBNET_LAUNCH_CLASSIC "classic"
#define USBNET_LAUNCH_RX_KIB "rx_kib="
#define USBNET_LAUNCH_DEEP "rxdeep"
struct usbnet_tuning {
    int huge, classic, rx_kib, deep;
};
static inline int usbnet_rx_kib_ok(int v)
{
    return v == 48 || v == 64 || v == 96 || v == 128;
}
/* Reads the words of one line (anything after the first '\n' is not read); unknown words are left
 * out, so an older or newer helper never stops a daemon from starting. Returns whether "large" was
 * among them. rx_kib is kept only at 48, 64, 96 or 128. */
static inline int usbnet_tuning_parse(const char *text, struct usbnet_tuning *t)
{
    int large = 0;

    t->huge = t->classic = t->rx_kib = t->deep = 0;
    while (text && *text && *text != '\n' && *text != '\r') {
        const char *end = text;
        unsigned n;

        while (*end && *end != ' ' && *end != '\n' && *end != '\r') end++;
        n = (unsigned)(end - text);
        if (n == sizeof USBNET_LAUNCH_LARGE - 1 && !__builtin_memcmp(text, USBNET_LAUNCH_LARGE, n)) large = 1;
        else if (n == sizeof USBNET_LAUNCH_HUGE - 1 && !__builtin_memcmp(text, USBNET_LAUNCH_HUGE, n)) t->huge = 1;
        else if (n == sizeof USBNET_LAUNCH_CLASSIC - 1 && !__builtin_memcmp(text, USBNET_LAUNCH_CLASSIC, n)) t->classic = 1;
        else if (n == sizeof USBNET_LAUNCH_DEEP - 1 && !__builtin_memcmp(text, USBNET_LAUNCH_DEEP, n)) t->deep = 1;
        else if (n > sizeof USBNET_LAUNCH_RX_KIB - 1 && n <= sizeof USBNET_LAUNCH_RX_KIB + 3 &&
                 !__builtin_memcmp(text, USBNET_LAUNCH_RX_KIB, sizeof USBNET_LAUNCH_RX_KIB - 1)) {
            const char *p = text + sizeof USBNET_LAUNCH_RX_KIB - 1;
            int v = 0;

            while (p < end && *p >= '0' && *p <= '9') v = v * 10 + (*p++ - '0');
            if (p == end && usbnet_rx_kib_ok(v)) t->rx_kib = v;
        }
        text = *end == ' ' ? end + 1 : end;
    }
    return large;
}
/* The words for `t` (no "large", no newline): "" when everything is the default. */
static inline int usbnet_tuning_words(const struct usbnet_tuning *t, char *out, unsigned cap)
{
    unsigned n = 0;
    const char *w[4] = {t->huge ? USBNET_LAUNCH_HUGE : 0, t->classic ? USBNET_LAUNCH_CLASSIC : 0, 0,
                        t->deep ? USBNET_LAUNCH_DEEP : 0};
    char kib[16];
    int i;

    if (usbnet_rx_kib_ok(t->rx_kib)) {
        kib[0] = 'r', kib[1] = 'x', kib[2] = '_', kib[3] = 'k', kib[4] = 'i', kib[5] = 'b', kib[6] = '=';
        i = 7;
        if (t->rx_kib >= 100) kib[i++] = (char)('0' + t->rx_kib / 100);
        kib[i++] = (char)('0' + t->rx_kib / 10 % 10);
        kib[i++] = (char)('0' + t->rx_kib % 10);
        kib[i] = '\0';
        w[2] = kib;
    }
    if (!cap) return -1;
    out[0] = '\0';
    for (i = 0; i < 4; i++) {
        unsigned len;

        if (!w[i]) continue;
        len = (unsigned)__builtin_strlen(w[i]);
        if (n + (n ? 1 : 0) + len + 1 > cap) return -1;
        if (n) out[n++] = ' ';
        __builtin_memcpy(out + n, w[i], len);
        n += len;
        out[n] = '\0';
    }
    return (int)n;
}
#define USBNET_KEY_HEX 64
#define USBNET_REQ_MAX 1024u
#define USBNET_REPLY_MAX (16u * 1024u)
#define USBNET_HELPER_SILENT_S 120

/* The ports the daemon serves on the adapter's address (each joined to 127.0.0.1, same port). */
#define USBNET_AVA1_PORT 9120
#define USBNET_MINION_PORT 9180
/* Stream & Install's relay lane (the helper's stream_relay.h, SRELAY_LANE_PORT): the engine dials it
 * on the adapter's address and the helper feeds the PS5's installer from it. */
#define USBNET_RELAY_PORT 9186

/* Daemon states, as named in the status JSON. */
#define USBNET_ST_STARTING "starting"       /* finding the chip, bringing it up */
#define USBNET_ST_NO_LINK "no_link"         /* up, no cable or nothing at the other end */
#define USBNET_ST_NO_ADDRESS "no_address"   /* a link, still waiting for an address */
#define USBNET_ST_READY "ready"             /* a link and an address: serving */
#define USBNET_ST_STOPPING "stopping"
#define USBNET_ST_FAILED "failed"           /* bring-up failed or the adapter was lost; "why" says */
#define USBNET_ST_UNSUPPORTED "unsupported" /* a Realtek ID this daemon does not drive (an OEM revision) */
#define USBNET_ST_NONE "none"               /* the adapter went away before the daemon found it */

/* Minion sees every connection the daemon joins to it as 127.0.0.1. So that the console's own
 * browser keeps its rights and a LAN client does not get them, the daemon starts each Minion
 * connection with one PROXY protocol v1 line naming the client:
 *   "PROXY TCP4 <client> <adapter ip> <client port> 9180\r\n"
 * Minion's server accepts the line only from a loopback peer (webui_proxy_line, webui_http.h). */
#define USBNET_PROXY_LINE_MAX 108

#endif
