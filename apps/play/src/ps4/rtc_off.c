/* PS5Upload Play - PS4 spike: the WebRTC library's C interface (rtc/include/ps5rtc.h) with no
 * library behind it. The Rust staticlib is built for the PS5 only; on the PS4 every call fails,
 * route_pick never offers the WebRTC way (PLAY_PS4) and the engine's bridge carries the internet
 * route. SPDX-License-Identifier: GPL-3.0-or-later */
#include <ps5rtc.h>

prtc *prtc_new(uint64_t now_us, const char *label)
{
    (void)now_us, (void)label;
    return 0;
}
void prtc_free(prtc *p) { (void)p; }
int prtc_add_local(prtc *p, prtc_addr addr, int srflx, prtc_addr base, char *line, size_t cap)
{
    (void)p, (void)addr, (void)srflx, (void)base, (void)line, (void)cap;
    return PRTC_ERR;
}
int prtc_add_remote(prtc *p, const char *candidate_line)
{
    (void)p, (void)candidate_line;
    return PRTC_ERR;
}
int prtc_offer(prtc *p, char *out, size_t cap)
{
    (void)p, (void)out, (void)cap;
    return PRTC_ERR;
}
int prtc_accept_answer(prtc *p, const char *sdp)
{
    (void)p, (void)sdp;
    return PRTC_ERR;
}
int prtc_answer(prtc *p, const char *offer, char *out, size_t cap)
{
    (void)p, (void)offer, (void)out, (void)cap;
    return PRTC_ERR;
}
int prtc_input(prtc *p, uint64_t now_us, prtc_addr src, prtc_addr dst, const uint8_t *data, size_t len)
{
    (void)p, (void)now_us, (void)src, (void)dst, (void)data, (void)len;
    return PRTC_ERR;
}
int prtc_timeout(prtc *p, uint64_t now_us)
{
    (void)p, (void)now_us;
    return PRTC_ERR;
}
int prtc_poll(prtc *p, prtc_event *ev, uint8_t *buf, size_t cap)
{
    (void)p, (void)ev, (void)buf, (void)cap;
    return PRTC_ERR;
}
int prtc_send(prtc *p, const uint8_t *data, size_t len, int binary)
{
    (void)p, (void)data, (void)len, (void)binary;
    return PRTC_ERR;
}
size_t prtc_buffered(prtc *p)
{
    (void)p;
    return 0;
}
int prtc_alive(prtc *p)
{
    (void)p;
    return 0;
}
void prtc_close(prtc *p) { (void)p; }
