/* The USB Ethernet adapter's pure parts on the host (payload/usbnet/README.md):
 *   - the helper's: supported IDs, /dev/ugen names, the settings file, IPv4 checks (usbnet_util.c);
 *   - the daemon's codecs: descriptors (rtl.c, ncm.c), the receive aggregate walk and the transmit
 *     descriptor (the ring of bulk transfers carries exactly these), register requests, the PHY status;
 *   - the link debounce and the state the daemon reports (link.c);
 *   - the PROXY line the daemon writes and Minion's server reads (link.c, webui_http.c).
 * The configuration fixtures are real captures of an RTL8159 adapter, taken from tom-ps5-usbnet's
 * tests (https://github.com/wujiezero/tom-ps5-usbnet, GPL-3.0-or-later, tests/mock_descriptors.h). */
#include "usbnet.h"
#include "webui_http.h"

#include "../usbnet/frame.h"
#include "../usbnet/huge_watch.h"
#include "../usbnet/fwd.h"
#include "../usbnet/link.h"
#include "../usbnet/ncm.h"
#include "../usbnet/rtl.h"
#include "../usbnet/vendor.h"
#include "usbnet_proto.h"

#include <arpa/inet.h>
#include <stdio.h>
#include <string.h>

static int failures;
static void check(int ok, const char *label) {
    printf("  %s %s\n", ok ? "PASS" : "FAIL", label);
    if (!ok) failures++;
}

static const uint8_t captured_ecm[] = {
    0x09,0x02,0x62,0x00,0x02,0x03,0x00,0xa0,0x44,0x09,0x04,0x00,0x00,0x01,0x02,0x06,
    0x00,0x05,0x05,0x24,0x00,0x10,0x01,0x05,0x24,0x06,0x00,0x01,0x0d,0x24,0x0f,0x03,
    0x1f,0x50,0x31,0x00,0xee,0x05,0x00,0x80,0x00,0x07,0x05,0x83,0x03,0x10,0x00,0x0b,
    0x06,0x30,0x00,0x00,0x08,0x00,0x09,0x04,0x01,0x00,0x00,0x0a,0x00,0x00,0x00,0x09,
    0x04,0x01,0x01,0x02,0x0a,0x00,0x00,0x04,0x07,0x05,0x81,0x02,0x00,0x04,0x00,0x06,
    0x30,0x06,0x00,0x00,0x00,0x07,0x05,0x02,0x02,0x00,0x04,0x00,0x06,0x30,0x06,0x00,
    0x00,0x00,
};
static const uint8_t captured_ssp[] = {
    0x09,0x02,0x68,0x00,0x02,0x02,0x00,0xa0,0x44,0x09,0x04,0x00,0x00,0x01,0x02,0x0d,
    0x00,0x05,0x05,0x24,0x00,0x10,0x01,0x05,0x24,0x06,0x00,0x01,0x0d,0x24,0x0f,0x03,
    0x1f,0x50,0x31,0x00,0xee,0x05,0x00,0x80,0x00,0x06,0x24,0x1a,0x00,0x01,0x2b,0x07,
    0x05,0x83,0x03,0x10,0x00,0x0b,0x06,0x30,0x00,0x00,0x08,0x00,0x09,0x04,0x01,0x00,
    0x00,0x0a,0x00,0x01,0x00,0x09,0x04,0x01,0x01,0x02,0x0a,0x00,0x01,0x04,0x07,0x05,
    0x81,0x02,0x00,0x04,0x00,0x06,0x30,0x06,0x00,0x00,0x00,0x07,0x05,0x02,0x02,0x00,
    0x04,0x00,0x06,0x30,0x06,0x00,0x00,0x00,
};
static const uint8_t captured_vendor_hs[] = {
    0x09,0x02,0x27,0x00,0x01,0x01,0x00,0xa0,0xfa,0x09,0x04,0x00,0x00,0x03,0xff,0xff,
    0x00,0x00,0x07,0x05,0x81,0x02,0x00,0x02,0x00,0x07,0x05,0x02,0x02,0x00,0x02,0x00,
    0x07,0x05,0x83,0x03,0x10,0x00,0x0b,
};

static void test_helper_parts(void) {
    int bus = -1, addr = -1, on;
    char ip[16], mask[16], gw[16];
    printf("helper: IDs, nodes, settings\n");
    check(usbnet_supported(0x0bda, 0x8156) == USBNET_CHIP_8156B, "0bda:8156 is the RTL8156B family");
    check(usbnet_supported(0x0bda, 0x8157) == USBNET_CHIP_8157, "0bda:8157 is the RTL8157");
    check(usbnet_supported(0x0bda, 0x815a) == USBNET_CHIP_8159, "0bda:815a is the RTL8159");
    check(usbnet_supported(0x0bda, 0x8153) == USBNET_CHIP_NONE, "the gigabit RTL8153 is not driven");
    check(usbnet_supported(0x2357, 0x8156) == USBNET_CHIP_NONE, "an OEM vendor ID is not guessed at");
    /* An adapter found but not driven is named, so the status does not read "no adapter". */
    check(usbnet_unsupported_why(0x0bda, 0x8156) == NULL && usbnet_unsupported_why(0x0bda, 0x815a) == NULL,
          "a supported adapter is not called unsupported");
    check(usbnet_unsupported_why(0x0bda, 0x8153) && strstr(usbnet_unsupported_why(0x0bda, 0x8153), "RTL8153"),
          "0bda:8153: found, named a gigabit RTL8153");
    check(usbnet_unsupported_why(0x0bda, 0x8152) && strstr(usbnet_unsupported_why(0x0bda, 0x8152), "RTL8152"),
          "0bda:8152: found, named an RTL8152");
    check(usbnet_unsupported_why(0x17ef, 0x721e) && strstr(usbnet_unsupported_why(0x17ef, 0x721e), "maker's own USB ID") &&
              usbnet_unsupported_why(0x2357, 0x0601) && usbnet_unsupported_why(0x20f4, 0xe02c) &&
              usbnet_unsupported_why(0x0b05, 0x1d91),
          "a Realtek-based adapter under its maker's own ID (Linux r8152's table): found, not supported");
    check(usbnet_unsupported_why(0x046d, 0xc52b) == NULL && usbnet_unsupported_why(0x2357, 0x8156) == NULL &&
              usbnet_unsupported_why(0x0bda, 0x5411) == NULL,
          "a keyboard receiver, an ID no driver lists, and a Realtek hub are not adapters");
    check(strlen(usbnet_unsupported_why(0x17ef, 0x721e)) + 11 < 160, "the reason fits the status's error field");
    check(usbnet_chip_max_mbps(USBNET_CHIP_8157) == 5000 && !strcmp(usbnet_chip_name(USBNET_CHIP_8159), "RTL8159"),
          "names and top rates");
    check(usbnet_parse_ugen("ugen0.3", &bus, &addr) == 0 && bus == 0 && addr == 3, "ugen0.3");
    check(usbnet_parse_ugen("ugen12.31", &bus, &addr) == 0 && bus == 12 && addr == 31, "ugen12.31");
    check(usbnet_parse_ugen("ugen0.3.1", &bus, &addr) != 0 && usbnet_parse_ugen("ugen.3", &bus, &addr) != 0 &&
              usbnet_parse_ugen("usb", &bus, &addr) != 0 && usbnet_parse_ugen("ugen01.2", &bus, &addr) != 0,
          "endpoint nodes, bad names and leading zeros are not devices");
    check(usbnet_ipv4_ok("192.168.1.20") && !usbnet_ipv4_ok("192.168.1") && !usbnet_ipv4_ok("192.168.1.256") &&
              !usbnet_ipv4_ok("192.168.01.2") && !usbnet_ipv4_ok(" 1.2.3.4") && !usbnet_ipv4_ok(""),
          "IPv4 addresses, nothing else");
    check(usbnet_parse_settings("", &on, ip, mask, gw) == 0 && on && !ip[0], "no file: on, DHCP");
    check(usbnet_parse_settings("off\n", &on, ip, mask, gw) == 0 && !on, "off");
    check(usbnet_parse_settings("ip 10.0.0.9 255.255.255.0 10.0.0.1\n", &on, ip, mask, gw) == 0 && on &&
              !strcmp(ip, "10.0.0.9") && !strcmp(mask, "255.255.255.0") && !strcmp(gw, "10.0.0.1"),
          "a static address with a gateway");
    check(usbnet_parse_settings("ip 10.0.0.9 255.255.0.0\r\n", &on, ip, mask, gw) == 0 && !gw[0], "no gateway, CRLF");
    check(usbnet_parse_settings("off\nip 10.0.0.300 255.0.0.0\n", &on, ip, mask, gw) != 0 && !on && !ip[0],
          "a bad line: DHCP, and off stays off");
    check(!usbnet_parse_large("") && !usbnet_parse_large(NULL) && !usbnet_parse_large("0\n") && !usbnet_parse_large("on") &&
              usbnet_parse_large("1\n") && usbnet_parse_large("1"),
          "large packets: off with no file, an empty one or anything else; on only for 1");
}

static void test_descriptors(void) {
    struct ncm_function f;
    struct rtl_usb_interface iface;
    struct rtl_usb_device dev = {0x0bda, 0x8156, 0, 0, 0};
    enum rtl_chip chip;
    uint8_t mac[6], s[26];
    static const char hex[] = "00E04C680001";
    int i;
    printf("daemon: descriptors\n");
    check(ncm_find_ecm_function(captured_ecm, sizeof captured_ecm, &f) == NCM_OK && f.ep_in == 0x81 && f.ep_out == 0x02 &&
              f.ep_notify == 0x83 && f.mac_string == 3 && f.data_iface == 1,
          "the ECM configuration: endpoints and the MAC string index");
    check(ncm_find_function(captured_ssp, sizeof captured_ssp, &f) == NCM_OK && f.in_mps == 1024, "the NCM configuration");
    check(ncm_find_ecm_function(captured_vendor_hs, sizeof captured_vendor_hs, &f) != NCM_OK,
          "the vendor configuration has no ECM function");
    check(rtl_parse_config(captured_vendor_hs, sizeof captured_vendor_hs, 0, 0, &iface) == 0 && iface.class_code == 0xff &&
              iface.bulk_in == 0x81 && iface.bulk_out == 0x02,
          "the vendor configuration's bulk pair (the one the daemon picks)");
    check(rtl_parse_config(captured_vendor_hs, sizeof captured_vendor_hs - 1, 0, 0, &iface) != 0, "a cut descriptor is refused");
    check(rtl_identify_target(&dev, 0x7410, &chip) == 0 && chip == RTL_8156B, "8156 + version 0x7410: RTL8156B");
    check(rtl_identify_target(&dev, 0x7030, &chip) != 0, "the first RTL8156 (0x7030) is not driven");
    /* The RTL8156B, BG and BL: every value Linux's r8152 and Realtek's own driver take for the
     * RTL8156B's path (RTL_VER_12, 13, 15) is driven. */
    check(rtl_identify_target(&dev, 0x7400, &chip) == 0 && chip == RTL_8156B && rtl_identify_target(&dev, 0x7420, &chip) == 0 &&
              chip == RTL_8156B,
          "8156 + 0x7400 / 0x7420 (the other RTL8156B revisions): RTL8156B");
    check(rtl_identify_target(&dev, 0x7410 | 0x000f, &chip) == 0 && chip == RTL_8156B, "the version's low bits are masked off");
    check(!strcmp(rtl_version_chip(0x7410), "RTL8156B") && !strcmp(rtl_version_chip(0x7420), "RTL8156B") &&
              strstr(rtl_version_chip(0x7030), "first") && strstr(rtl_version_chip(0x7020), "RTL8156") &&
              !strcmp(rtl_version_chip(0x5c20), "RTL8153") && !strcmp(rtl_version_chip(0x6400), "RTL8153C") &&
              !strcmp(rtl_version_chip(0x1030), "RTL8157") && !strcmp(rtl_version_chip(0x2020), "RTL8159") &&
              !strcmp(rtl_version_chip(0x4c10), "RTL8152"),
          "a rejected adapter's chip is named from its version (r8152's table)");
    check(rtl_version_chip(0x7440) == NULL && rtl_version_chip(0) == NULL, "a version no driver knows is not named");
    dev.pid = 0x815a;
    check(rtl_identify_target(&dev, 0x2020, &chip) == 0 && chip == RTL_8159, "815a + 0x2020: RTL8159");
    dev.pid = 0x8157;
    check(rtl_identify_target(&dev, 0x1030, &chip) == 0 && chip == RTL_8157, "8157 + 0x1030: RTL8157");
    dev.vid = 0x2357;
    check(rtl_identify_target(&dev, 0x1030, &chip) != 0, "an OEM vendor fails closed");
    s[0] = 26;
    s[1] = 3;
    for (i = 0; i < 12; i++) {
        s[2 + 2 * i] = (uint8_t)hex[i];
        s[3 + 2 * i] = 0;
    }
    check(ncm_parse_mac_string(s, sizeof s, mac) == NCM_OK && mac[0] == 0x00 && mac[1] == 0xe0 && mac[5] == 0x01,
          "the MAC string");
    s[4] = '1'; /* 01:e0:...: the group bit */
    check(ncm_parse_mac_string(s, sizeof s, mac) != NCM_OK, "a group address is refused");
}

static void test_aggregates(void) {
    uint8_t a[2][100], b[2][64], buf[4096], h[RTL_MAX_TX_HEADER];
    struct rtl_frame frames[2] = {{a[0], 100}, {b[0], 64}};
    struct rtl_frame_view views[8];
    struct rtl_write w;
    uint8_t setup[8], reply[4] = {0, 0, 0x20, 0x20};
    uint16_t version;
    size_t written = 0, count = 0;
    enum rtl_chip chips[3] = {RTL_8156B, RTL_8157, RTL_8159};
    int c;
    printf("daemon: bulk aggregates and registers\n");
    memset(a, 0xa5, sizeof a);
    memset(b, 0x5a, sizeof b);
    for (c = 0; c < 3; c++) {
        char label[96];
        int ok = rtl_rx_fixture_encode(chips[c], frames, 2, buf, sizeof buf, &written) == 0 &&
                 rtl_rx_scan(chips[c], buf, written, views, 8, &count) == 0 && count == 2 && views[0].len == 100 &&
                 views[1].len == 64 && !memcmp(views[1].data, b[0], 64);
        snprintf(label, sizeof label, "chip %d: two frames in one bulk IN transfer come out whole, FCS off", (int)chips[c]);
        check(ok, label);
        ok = rtl_rx_scan(chips[c], buf, written - 10, views, 8, &count) != 0 && count == 1;
        snprintf(label, sizeof label, "chip %d: a cut aggregate still gives the frames before the cut", (int)chips[c]);
        check(ok, label);
    }
    check(rtl_tx_header(RTL_8156B, h, 60) == 8 && rtl_tx_header(RTL_8159, h, 60) == 16 && rtl_tx_header(RTL_8157, h, 59) < 0,
          "transmit descriptors: 8 bytes on the RTL8156B, 16 on the others, no frame under 60");
    check(rtl_tx_encode(RTL_8159, frames, 2, buf, sizeof buf, &written) == 0 &&
              rtl_tx_decode(RTL_8159, buf, written, views, 8, &count) == 0 && count == 2,
          "a transmit aggregate decodes back");
    check(rtl_write_request(&w, RTL_MCU_PLA, 0xe813, 1, 0x0c) == 0 && w.setup[0] == 0x40 && w.setup[2] == 0x10 &&
              w.setup[3] == 0xe8 && w.data[3] == 0x0c,
          "a one-byte register write goes out shifted into its dword");
    check(rtl_write_request(&w, RTL_MCU_PLA, 0xe813, 2, 1) != 0, "an unaligned word write is refused");
    check(rtl_version_request(setup) == 0 && setup[0] == 0xc0 && rtl_version_reply(reply, 4, &version) == 0 &&
              version == 0x2020,
          "the version request and reply");
    check(rtl_phy_link(0x0402) && rtl_phy_mbps(0x0402) == 2500 && rtl_phy_mbps(0x1002) == 5000 &&
              rtl_phy_mbps(0x4002) == 10000 && rtl_phy_mbps(0x0012) == 1000 && !rtl_phy_link(0x0400),
          "PHY status: link bit and rate");
}

static void le32_put(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)v, p[1] = (uint8_t)(v >> 8), p[2] = (uint8_t)(v >> 16), p[3] = (uint8_t)(v >> 24);
}

/* Large packets (off unless the user turns them on): 9014-byte frames through the same codec, in
 * the 48 KiB a bulk IN transfer holds, and a length no frame may have. */
static void test_large_frames(void) {
    enum { RX_BYTES = 48 * 1024 }; /* vendor.h's VND_RX_BYTES */
    static uint8_t big[2][LARGE_FRAME], small[60], buf[RX_BYTES], out[RTL_MAX_FRAME + 64];
    struct rtl_frame frames[5] = {{big[0], LARGE_FRAME}, {small, 60}, {big[1], LARGE_FRAME}, {big[0], LARGE_FRAME}, {big[1], LARGE_FRAME}};
    struct rtl_frame five[5] = {{big[0], LARGE_FRAME}, {big[1], LARGE_FRAME}, {big[0], LARGE_FRAME}, {big[1], LARGE_FRAME}, {big[0], LARGE_FRAME}};
    struct rtl_frame six[6];
    struct rtl_frame_view views[8];
    enum rtl_chip chips[3] = {RTL_8156B, RTL_8157, RTL_8159};
    uint8_t h[RTL_MAX_TX_HEADER];
    size_t written = 0, count = 0, i;
    int c;
    printf("daemon: large frames\n");
    for (i = 0; i < LARGE_FRAME; i++) {
        big[0][i] = (uint8_t)(i * 3 + 1);
        big[1][i] = (uint8_t)(i * 5 + 2);
    }
    memset(small, 0x5a, sizeof small);
    for (i = 0; i < 6; i++) six[i] = five[i % 5];
    check(LARGE_MTU == 9000 && LARGE_FRAME == 9014 && LARGE_FRAME + 4 <= RTL_MAX_FRAME, "9000 + 14 bytes, with room for a VLAN tag under the codec's limit");
    for (c = 0; c < 3; c++) {
        struct rtl_format f;
        char label[128];
        int ok = rtl_rx_fixture_encode(chips[c], frames, 3, buf, sizeof buf, &written) == 0 &&
                 rtl_rx_scan(chips[c], buf, written, views, 8, &count) == 0 && count == 3 && views[0].len == LARGE_FRAME &&
                 views[1].len == 60 && views[2].len == LARGE_FRAME && !memcmp(views[0].data, big[0], LARGE_FRAME) &&
                 !memcmp(views[1].data, small, 60) && !memcmp(views[2].data, big[1], LARGE_FRAME);
        snprintf(label, sizeof label, "chip %d: a large frame, a small one and a large one in one transfer come out whole", (int)chips[c]);
        check(ok, label);
        ok = rtl_rx_fixture_encode(chips[c], five, 5, buf, sizeof buf, &written) == 0 && written <= RX_BYTES &&
             rtl_rx_scan(chips[c], buf, written, views, 8, &count) == 0 && count == 5 && !memcmp(views[4].data, big[0], LARGE_FRAME) &&
             rtl_rx_fixture_encode(chips[c], six, 6, buf, sizeof buf, &written) == RTL_ENOSPC;
        snprintf(label, sizeof label, "chip %d: five large frames fit a 48 KiB transfer, a sixth does not (nothing is written)", (int)chips[c]);
        check(ok, label);
        /* A cut inside the second large frame: the first is still given, nothing is read past the end. */
        ok = rtl_rx_fixture_encode(chips[c], five, 2, buf, sizeof buf, &written) == 0 &&
             rtl_rx_scan(chips[c], buf, written - 4000, views, 8, &count) == RTL_ETRUNC && count == 1 && views[0].len == LARGE_FRAME;
        snprintf(label, sizeof label, "chip %d: a transfer cut inside a large frame gives the frames before it", (int)chips[c]);
        check(ok, label);
        /* A descriptor that claims more than any frame may be: refused, with what came before. */
        rtl_get_format(chips[c], &f);
        ok = rtl_rx_fixture_encode(chips[c], frames + 1, 1, buf, sizeof buf, &written) == 0;
        written = (written + f.rx_align - 1) & ~(f.rx_align - 1);
        memset(buf + written, 0, f.rx_header);
        le32_put(buf + written, chips[c] == RTL_8156B ? RTL_MAX_FRAME + 5 : (RTL_MAX_FRAME + 5) << 17);
        ok = ok && rtl_rx_scan(chips[c], buf, sizeof buf, views, 8, &count) == RTL_EFORMAT && count == 1 && views[0].len == 60;
        le32_put(buf + written, chips[c] == RTL_8156B ? RTL_MAX_FRAME + 4 : (RTL_MAX_FRAME + 4) << 17);
        ok = ok && rtl_rx_scan(chips[c], buf, written + f.rx_header + RTL_MAX_FRAME + 4, views, 8, &count) == 0 && count == 2 &&
             views[1].len == RTL_MAX_FRAME;
        snprintf(label, sizeof label, "chip %d: a length over the largest frame is refused, the largest itself is taken", (int)chips[c]);
        check(ok, label);
        ok = rtl_tx_encode(chips[c], frames, 1, out, sizeof out, &written) == 0 &&
             rtl_tx_decode(chips[c], out, written, views, 8, &count) == 0 && count == 1 && views[0].len == LARGE_FRAME &&
             !memcmp(views[0].data, big[0], LARGE_FRAME);
        snprintf(label, sizeof label, "chip %d: a large frame goes out and decodes back", (int)chips[c]);
        check(ok, label);
    }
    check(rtl_tx_header(RTL_8156B, h, LARGE_FRAME) == 8 && rtl_tx_header(RTL_8159, h, LARGE_FRAME) == 16 &&
              rtl_tx_header(RTL_8157, h, RTL_MAX_FRAME) == 16 && rtl_tx_header(RTL_8157, h, RTL_MAX_FRAME + 1) < 0 &&
              rtl_tx_header(RTL_8156B, h, RTL_MAX_FRAME + 1) < 0,
          "transmit descriptors: a large frame is described, one over the limit is not");
    /* One large frame and its descriptor fit the smallest transfer the daemon fills (16 KiB), two do not. */
    check(16 + LARGE_FRAME <= 16 * 1024 && 2 * (16 + LARGE_FRAME) > 16 * 1024, "one large frame per 16 KiB transfer out");
}

/* #986: 16K frames through the codec, and seven of them in one 128 KiB receive transfer. */
static void test_huge_frames(void) {
    static const enum rtl_chip chips[3] = {RTL_8156B, RTL_8157, RTL_8159};
    static uint8_t big[HUGE_FRAME], buf[128 * 1024];
    static struct rtl_frame_view views[16];
    struct rtl_frame frames[7];
    size_t written = 0, count = 0, i;
    int c, ok = 1;

    check(HUGE_MTU == 16362 && HUGE_FRAME == 16376 && HUGE_FRAME + 4 <= RTL_MAX_FRAME && RTL_MAX_FRAME == 16384,
          "16362 + 14 bytes, with a VLAN tag's room, is the codec's limit: the chips' 16 KiB receive size");
    for (i = 0; i < HUGE_FRAME; i++) big[i] = (uint8_t)(i * 31 + 7);
    for (i = 0; i < 7; i++) frames[i].data = big, frames[i].len = HUGE_FRAME;
    for (c = 0; c < 3; c++) {
        ok = ok && rtl_rx_fixture_encode(chips[c], frames, 7, buf, sizeof buf, &written) == 0 && written <= sizeof buf &&
             rtl_rx_scan(chips[c], buf, written, views, 16, &count) == 0 && count == 7 && views[6].len == HUGE_FRAME &&
             !memcmp(views[6].data, big, HUGE_FRAME);
    }
    check(ok, "seven 16K frames in a 128 KiB aggregate, read back whole on every chip");
    check(16 + HUGE_FRAME > 16 * 1024 && 16 * 1024 - 16 - 14 - 40 == 16314,
          "a 16K frame does not fit a 16 KiB transfer out: the RTL8157 sends segments of at most 16314 bytes");
}

/* #986: the receive tuning words the helper passes in the key file's third line. */
static void test_tuning_words(void) {
    struct usbnet_tuning t;
    char w[64];

    check(!usbnet_tuning_parse("", &t) && !t.huge && !t.classic && !t.rx_kib && usbnet_tuning_parse("large", &t) &&
              usbnet_tuning_parse("large\n", &t) && !t.huge,
          "no line: nothing; \"large\" alone: large packets, as before the words existed");
    check(usbnet_tuning_parse("large mtu16k rx_kib=96\n", &t) && t.huge && !t.classic && t.rx_kib == 96,
          "large packets at 16K with 96 KiB transfers");
    check(!usbnet_tuning_parse("classic", &t) && t.classic && !t.huge && !t.rx_kib, "the kill switch alone");
    check(!usbnet_tuning_parse("rx_kib=100 rx_kib=1280 rx_kib= rx_kib=64x future-word largex", &t) && !t.rx_kib && !t.huge &&
              !t.classic,
          "sizes other than 64, 96, 128 and unknown words are left out, never an error");
    check(!usbnet_tuning_parse("mtu16k\nlarge", &t) && t.huge, "only the first line is read");
    t.huge = 1, t.classic = 1, t.rx_kib = 128;
    check(usbnet_tuning_words(&t, w, sizeof w) > 0 && !strcmp(w, "mtu16k classic rx_kib=128"), "written back as words");
    t.huge = 0, t.classic = 0, t.rx_kib = 64;
    check(usbnet_tuning_words(&t, w, sizeof w) == 9 && !strcmp(w, "rx_kib=64"), "one word");
    t.rx_kib = 0;
    check(usbnet_tuning_words(&t, w, sizeof w) == 0 && !w[0], "the default: no words");
    t.huge = 1, t.classic = 1, t.rx_kib = 96;
    check(usbnet_tuning_words(&t, w, 10) < 0, "a buffer too small says so");
    /* #986, 13.0.22: 48 KiB chosen by hand (the old size, now that automatic means 128 KiB on the
     * RTL8157/8159), and "Maximum speed" */
    check(!usbnet_tuning_parse("rx_kib=48 rxdeep", &t) && t.rx_kib == 48 && t.deep && !t.huge, "48 KiB and maximum speed");
    check(!usbnet_tuning_parse("rx_kib=32 rxdeepx", &t) && !t.rx_kib && !t.deep, "other sizes and near words left out");
    t.huge = 1, t.classic = 1, t.rx_kib = 128, t.deep = 1;
    check(usbnet_tuning_words(&t, w, 48) > 0 && !strcmp(w, "mtu16k classic rx_kib=128 rxdeep"),
          "every word fits the helper's 48-byte buffers");
    t.huge = 0, t.classic = 0, t.rx_kib = 48, t.deep = 0;
    check(usbnet_tuning_words(&t, w, sizeof w) > 0 && !strcmp(w, "rx_kib=48") && usbnet_tuning_parse(w, &t) == 0 && t.rx_kib == 48,
          "48 written and read back");
}

/* #986: 16K packets fall back to 9000 for the session when they never arrive or go missing. */
static void test_huge_watch(void) {
    struct huge_watch w;
    int k;

    huge_watch_arm(&w, 0);
    for (k = 0; k < 20000; k++) huge_watch_frame(&w, 9014);
    check(huge_watch_verdict(&w) == HUGE_KEEP, "not armed (9000 or no large packets): never a verdict");

    huge_watch_arm(&w, 1);
    for (k = 0; k < 7000; k++) huge_watch_frame(&w, 9018);
    check(huge_watch_verdict(&w) == HUGE_KEEP, "under 64 MiB of 9000-size frames: too early to say");
    for (k = 0; k < 1000; k++) huge_watch_frame(&w, 9018);
    check(huge_watch_verdict(&w) == HUGE_NONE_ARRIVED && huge_verdict_why(HUGE_NONE_ARRIVED)[0],
          "64 MiB and not one 16K frame: the computer or a switch uses 9000");

    huge_watch_arm(&w, 1);
    huge_watch_frame(&w, 16376);
    for (k = 0; k < 20000; k++) huge_watch_frame(&w, 9018);
    huge_watch_mss(&w, 16322);
    for (k = 0; k < 10; k++) huge_watch_gap(&w);
    check(huge_watch_verdict(&w) == HUGE_KEEP, "one 16K frame got through: 16K works, losses later are just losses");

    huge_watch_arm(&w, 1);
    huge_watch_mss(&w, 16322);
    huge_watch_gap(&w);
    huge_watch_gap(&w);
    check(huge_watch_verdict(&w) == HUGE_KEEP, "two holes: not yet");
    huge_watch_gap(&w);
    check(huge_watch_verdict(&w) == HUGE_DROPPED, "the PC offered 16K, none arrived, and segments came past holes: dropped");

    huge_watch_arm(&w, 1);
    huge_watch_mss(&w, 8960);
    for (k = 0; k < 10; k++) huge_watch_gap(&w);
    check(huge_watch_verdict(&w) == HUGE_KEEP, "a PC at 9000 with some loss is not a 16K problem");
}

#define BIT(n) (1u << (n))

/* What the chip says of a frame's checksums, read from the receive descriptor (rtl_rx_csum): only
 * "IPv4 checked, this kind of packet checked, nothing failed" counts. */
static void test_checksum_flags(void) {
    static uint8_t frame[100], buf[512];
    struct rtl_frame one = {frame, sizeof frame};
    struct rtl_frame_view v, views[2];
    size_t written = 0, count = 0;
    printf("daemon: the chip's checksum flags\n");
    memset(&v, 0, sizeof v);
    check(rtl_rx_csum(RTL_8156B, &v) == 0 && rtl_rx_csum(RTL_8157, &v) == 0 && rtl_rx_csum(RTL_8159, &v) == 0 &&
              rtl_rx_csum(RTL_8159, NULL) == 0,
          "no flags: nothing is vouched for");
    /* RTL8156B: opts2 says what was checked, opts3 what failed. */
    v.status[1] = BIT(19) | BIT(22);
    v.status[2] = 0;
    check(rtl_rx_csum(RTL_8156B, &v) == RTL_CSUM_TCP, "RTL8156B: IPv4 and TCP checked, no failure: TCP is good");
    v.status[2] = BIT(21);
    check(rtl_rx_csum(RTL_8156B, &v) == 0, "RTL8156B: the TCP failure bit: not good");
    v.status[2] = BIT(23);
    check(rtl_rx_csum(RTL_8156B, &v) == 0, "RTL8156B: the IPv4 header failure bit: not good");
    v.status[1] = BIT(22);
    v.status[2] = 0;
    check(rtl_rx_csum(RTL_8156B, &v) == 0, "RTL8156B: TCP checked but IPv4 not: not good");
    v.status[1] = BIT(19);
    check(rtl_rx_csum(RTL_8156B, &v) == 0, "RTL8156B: IPv4 checked, neither TCP nor UDP: not good");
    v.status[1] = BIT(19) | BIT(23);
    check(rtl_rx_csum(RTL_8156B, &v) == RTL_CSUM_UDP, "RTL8156B: IPv4 and UDP checked: UDP is good");
    v.status[2] = BIT(22);
    check(rtl_rx_csum(RTL_8156B, &v) == 0, "RTL8156B: the UDP failure bit: not good");
    v.status[1] = BIT(20) | BIT(22);
    v.status[2] = 0;
    check(rtl_rx_csum(RTL_8156B, &v) == 0, "RTL8156B: IPv6 is not taken on the chip's word (no IPv6 here)");
    /* RTL8157 and RTL8159: all in opts3. */
    memset(&v, 0, sizeof v);
    v.status[2] = BIT(14) | BIT(10);
    check(rtl_rx_csum(RTL_8157, &v) == RTL_CSUM_TCP && rtl_rx_csum(RTL_8159, &v) == RTL_CSUM_TCP,
          "RTL8157/8159: IPv4 and TCP checked, no failure: TCP is good");
    check(rtl_rx_csum(RTL_8156B, &v) == 0, "the same bits mean nothing in the RTL8156B's descriptor");
    v.status[2] = BIT(14) | BIT(10) | BIT(24);
    check(rtl_rx_csum(RTL_8159, &v) == 0, "RTL8157/8159: the TCP failure bit: not good");
    v.status[2] = BIT(14) | BIT(10) | BIT(26);
    check(rtl_rx_csum(RTL_8159, &v) == 0, "RTL8157/8159: the IPv4 header failure bit: not good");
    v.status[2] = BIT(10);
    check(rtl_rx_csum(RTL_8159, &v) == 0, "RTL8157/8159: TCP checked but IPv4 not: not good");
    v.status[2] = BIT(15) | BIT(10);
    check(rtl_rx_csum(RTL_8159, &v) == 0, "RTL8157/8159: IPv6 is not taken on the chip's word");
    v.status[2] = BIT(14) | BIT(11);
    check(rtl_rx_csum(RTL_8157, &v) == RTL_CSUM_UDP, "RTL8157/8159: IPv4 and UDP checked: UDP is good");
    v.status[2] = BIT(14) | BIT(11) | BIT(25);
    check(rtl_rx_csum(RTL_8157, &v) == 0, "RTL8157/8159: the UDP failure bit: not good");
    /* From the bytes of a transfer: the walk hands the descriptor words on unchanged. */
    memset(frame, 0x11, sizeof frame);
    check(rtl_rx_fixture_encode(RTL_8156B, &one, 1, buf, sizeof buf, &written) == 0 &&
              rtl_rx_scan(RTL_8156B, buf, written, views, 2, &count) == 0 && count == 1 && rtl_rx_csum(RTL_8156B, &views[0]) == 0,
          "RTL8156B: a descriptor without flags, from a transfer: nothing vouched for");
    le32_put(buf + 4, BIT(19) | BIT(22));
    check(rtl_rx_scan(RTL_8156B, buf, written, views, 2, &count) == 0 && rtl_rx_csum(RTL_8156B, &views[0]) == RTL_CSUM_TCP,
          "RTL8156B: the flags in the transfer's second word are read");
    check(rtl_rx_fixture_encode(RTL_8159, &one, 1, buf, sizeof buf, &written) == 0 &&
              rtl_rx_scan(RTL_8159, buf, written, views, 2, &count) == 0 && rtl_rx_csum(RTL_8159, &views[0]) == 0,
          "RTL8159: a descriptor without flags, from a transfer: nothing vouched for");
    le32_put(buf + 8, BIT(14) | BIT(10));
    check(rtl_rx_scan(RTL_8159, buf, written, views, 2, &count) == 0 && count == 1 && views[0].len == sizeof frame &&
              rtl_rx_csum(RTL_8159, &views[0]) == RTL_CSUM_TCP,
          "RTL8159: the flags in the transfer's third word are read, the length is not disturbed");
}

/* The receive thread's spin guard (vendor.h, #986): no nap once a burst is reaped, a nap while a
 * poll keeps saying ready with nothing to take. */
static void test_rx_nap(void) {
    int ready = 1;                      /* a poll woke for a transfer */

    check(vnd_rx_next(&ready, 3) == VND_RX_REAP, "transfers taken: reap again, no poll");
    check(vnd_rx_next(&ready, 0) == VND_RX_POLL, "the burst reaped: poll at once, no nap after it");
    ready = 1;
    check(vnd_rx_next(&ready, 0) == VND_RX_NAP_POLL, "ready with nothing to take: nap before polling");
    ready = 1;
    check(vnd_rx_next(&ready, 0) == VND_RX_NAP_POLL, "and again while the poll stays ready: it never spins");
    ready = 0;
    check(vnd_rx_next(&ready, 0) == VND_RX_POLL, "a poll that timed out: poll again, no nap");
    ready = -1;
    check(vnd_rx_next(&ready, 0) == VND_RX_POLL, "a poll that failed: poll again, no nap");
}

static void test_link(void) {
    struct usbn_link s;
    memset(&s, 0, sizeof s);
    printf("daemon: link and state\n");
    check(usbn_link_phy(&s, 1, 0x0402) == 1 && s.up && s.mbps == 2500, "link up at 2.5G");
    check(!strcmp(usbn_link_state(&s, 0, 1000), USBNET_ST_NO_ADDRESS), "no address yet");
    check(!strcmp(usbn_link_state(&s, 1, 2000), USBNET_ST_READY), "an address: ready");
    check(usbn_link_phy(&s, 0, 0) == 0 && usbn_link_phy(&s, 0, 0) == 0 && s.up, "two unreadable status reads: still up");
    check(usbn_link_phy(&s, 0, 0) == 1 && !s.up, "the third: down");
    check(!strcmp(usbn_link_state(&s, 1, 3000), USBNET_ST_READY), "down for 0 s: still ready (a blink is not a switch)");
    check(!strcmp(usbn_link_state(&s, 1, 5999), USBNET_ST_READY), "down for 2.999 s: still ready");
    check(!strcmp(usbn_link_state(&s, 1, 6000), USBNET_ST_NO_LINK), "down for 3 s: no link (transfers use the console)");
    check(usbn_link_phy(&s, 1, 0x0402) == 1 && !strcmp(usbn_link_state(&s, 1, 6500), USBNET_ST_READY),
          "back up with an address: ready at once");
    check(usbn_link_phy(&s, 1, 0x1002) == 2 && s.mbps == 5000, "a new rate is a change of its own");
    check(s.changes == 3, "three up/down changes counted");
}

static void test_proxy(void) {
    char line[USBNET_PROXY_LINE_MAX + 1];
    uint32_t client = 0, peer;
    size_t n;
    int r;
    printf("Minion's PROXY line\n");
    inet_pton(AF_INET, "192.168.1.77", &peer);
    n = fwd_proxy_line(line, sizeof line, peer, 51234, "192.168.1.50", 9180);
    check(n > 0 && !strcmp(line, "PROXY TCP4 192.168.1.77 192.168.1.50 51234 9180\r\n"), "the daemon writes it");
    r = webui_proxy_line(line, n, &client);
    check(r == (int)n && client == 0xC0A8014Du, "Minion reads the client from it");
    check(webui_proxy_line(line, 9, &client) == -1, "half a line: wait for the rest");
    check(webui_proxy_line("GET / HTTP/1.1\r\n", 16, &client) == 0, "a plain request is not one");
    check(webui_proxy_line("PROXY TCP4 1.2.3\r\n", 18, &client) == -2, "a bad address is refused");
    check(webui_proxy_line("PROXY TCP6 ::1 ::1 1 2\r\n", 24, &client) == 0, "TCP6 is not ours: not a PROXY line here");
}

int main(void) {
    test_helper_parts();
    test_descriptors();
    test_aggregates();
    test_large_frames();
    test_huge_frames();
    test_tuning_words();
    test_huge_watch();
    test_checksum_flags();
    test_rx_nap();
    test_link();
    test_proxy();
    printf("%s (%d failed)\n", failures ? "FAILED" : "ok", failures);
    return failures ? 1 : 0;
}
