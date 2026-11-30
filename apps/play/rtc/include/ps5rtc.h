/* A WebRTC data-channel peer (str0m, sans-IO) for the PS5 app. See ../README.md.
 * The app owns the UDP socket and the clock; nothing here blocks, sleeps or opens sockets.
 * SPDX-License-Identifier: GPL-3.0-or-later */
#ifndef PS5RTC_H
#define PS5RTC_H
#include <stddef.h>
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif

#define PRTC_OK 0
#define PRTC_ERR (-1)
#define PRTC_SMALL (-2) /* buffer too small: ev.len says the size; the same output comes again */
#define PRTC_BUSY (-3)  /* channel not open yet, or its buffer full */

enum {
    PRTC_EV_TIMEOUT = 1,  /* call prtc_timeout at ev.at_us (or sooner, on a datagram) */
    PRTC_EV_TRANSMIT = 2, /* send buf[0..len) from ev.src to ev.dst */
    PRTC_EV_OPEN = 3,     /* the channel is open */
    PRTC_EV_DATA = 4,     /* a message: buf[0..len), ev.binary */
    PRTC_EV_CLOSED = 5,
    PRTC_EV_ICE = 6,      /* ev.ice: 0 new, 1 checking, 2 connected, 3 completed, 4 disconnected */
    PRTC_EV_CONNECTED = 7, /* ICE and DTLS are through */
    PRTC_EV_PAIR = 8       /* the pair in use: ev.src this side's socket, ev.dst the other side */
};

typedef struct prtc prtc;
typedef struct {
    uint8_t ip[4]; /* a.b.c.d */
    uint16_t port; /* host order */
} prtc_addr;
typedef struct {
    int kind;
    prtc_addr src, dst;
    uint64_t at_us;
    size_t len;
    int binary;
    int ice;
} prtc_event;

prtc *prtc_new(uint64_t now_us, const char *label);
void prtc_free(prtc *p);
/* line (may be NULL): the candidate's SDP line, for a trickle. >=0 its length, PRTC_ERR not taken,
 * other <0: minus the size needed. */
int prtc_add_local(prtc *p, prtc_addr addr, int srflx, prtc_addr base, char *line, size_t cap);
int prtc_add_remote(prtc *p, const char *candidate_line);
int prtc_offer(prtc *p, char *out, size_t cap);              /* >=0 length, <0 minus the size needed */
int prtc_accept_answer(prtc *p, const char *sdp);
int prtc_answer(prtc *p, const char *offer, char *out, size_t cap);
int prtc_input(prtc *p, uint64_t now_us, prtc_addr src, prtc_addr dst, const uint8_t *data, size_t len);
int prtc_timeout(prtc *p, uint64_t now_us);
int prtc_poll(prtc *p, prtc_event *ev, uint8_t *buf, size_t cap);
int prtc_send(prtc *p, const uint8_t *data, size_t len, int binary);
size_t prtc_buffered(prtc *p);
int prtc_alive(prtc *p);
void prtc_close(prtc *p);

#ifdef __cplusplus
}
#endif
#endif
