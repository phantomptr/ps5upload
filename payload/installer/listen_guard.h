#ifndef PS5UPLOAD_INSTALLER_LISTEN_GUARD_H
#define PS5UPLOAD_INSTALLER_LISTEN_GUARD_H

/* Accept-loop policy shared by the :9115 listener and the loopback HTTP
 * server. An accept loop must never spin and never give up: after rest mode
 * or descriptor exhaustion accept() can fail on every call, and an errno the
 * loop did not expect (Sony's 163, once) must not end the server. */
#include <stdint.h>

/* How long a listener may fail continuously before it is rebuilt. */
#define INST_LISTEN_BROKEN_MS  5000u
/* The nap after an accept/poll error, so a failing listener costs no CPU. */
#define INST_LISTEN_BACKOFF_MS 100u
/* Poll slice: how soon a stop request is noticed by an idle listener. */
#define INST_LISTEN_SLICE_MS   250

typedef enum {
    INST_ACCEPT_RETRY = 0,   /* transient (EINTR, ECONNABORTED, EAGAIN): try again now */
    INST_ACCEPT_BUSY,        /* out of fds/buffers: back off; the listener itself is fine */
    INST_ACCEPT_BROKEN,      /* anything else, known or not: back off, count toward a rebuild */
} inst_accept_action_t;

inst_accept_action_t inst_accept_classify(int err);

/* 1 when a listener failing since `err_since_ms` (0 = not failing) has failed
 * for INST_LISTEN_BROKEN_MS by `now_ms`. */
int inst_listen_broken(uint64_t err_since_ms, uint64_t now_ms);

/* How long one install (its Sony calls, a fallback included) may stay in flight before the daemon gives
 * up on itself, when the request names no longer wait. Past the engine's own 900 s deadline on the
 * request (INSTALL_TIMEOUT in installer_client.rs): by then nobody is waiting for the answer, so this
 * can only end a call that will never return. Monotonic: a console in rest mode does not count. */
#define INST_SONY_CEILING_MS (16u * 60u * 1000u)

/* The most an install's `wait_s` can stretch the ceiling to (4 h). */
#define INST_SONY_CEILING_MAX_MS (4u * 60u * 60u * 1000u)

/* The ceiling for one install whose engine waits `wait_s` seconds for the answer (0: absent): a
 * minute past that wait, never below INST_SONY_CEILING_MS nor above INST_SONY_CEILING_MAX_MS. A
 * large PS5 package keeps Sony's call busy for many minutes before it answers (#1098); ending it
 * at 16 minutes failed a 141 GB install that was still being prepared. */
uint64_t inst_sony_ceiling_ms(uint32_t wait_s);

/* 1 when a Sony call in flight since `since_ms` (0 = none) has passed `ceiling_ms` by `now_ms`. */
int inst_sony_wedged(uint64_t since_ms, uint64_t now_ms, uint64_t ceiling_ms);

/* The whole request line must arrive within this of the accept, however it trickles in: a client
 * sending a byte every few seconds would otherwise hold a connection slot for hours (each recv waits
 * at most the 5 s socket timeout, and every byte restarts it). */
#define INST_REQ_HEAD_DEADLINE_MS 10000u

/* Milliseconds left of a deadline started at `start_ms` and `limit_ms` long, by `now_ms`: 0 when it
 * has passed (or the clock reads before the start), else at most `cap_ms`. */
unsigned inst_deadline_left_ms(uint64_t start_ms, uint64_t limit_ms, uint64_t now_ms, unsigned cap_ms);

/* CLOCK_MONOTONIC milliseconds; never 0 (0 means "not failing" above). */
uint64_t inst_mono_ms(void);

void inst_nap_ms(unsigned ms);

/* Take a connection slot: 1 when `*count` was below `max` (and is now one
 * higher), 0 when full. inst_slot_release gives one back. */
int  inst_slot_take(volatile int *count, int max);
void inst_slot_release(volatile int *count);

#endif /* PS5UPLOAD_INSTALLER_LISTEN_GUARD_H */
