#include "listen_guard.h"

#include <errno.h>
#include <time.h>

inst_accept_action_t inst_accept_classify(int err) {
    switch (err) {
    case EINTR:
    case ECONNABORTED:
    case EAGAIN:
#if defined(EWOULDBLOCK) && EWOULDBLOCK != EAGAIN
    case EWOULDBLOCK:
#endif
        return INST_ACCEPT_RETRY;
    case EMFILE:
    case ENFILE:
    case ENOBUFS:
    case ENOMEM:
        return INST_ACCEPT_BUSY;
    default:
        return INST_ACCEPT_BROKEN;
    }
}

int inst_listen_broken(uint64_t err_since_ms, uint64_t now_ms) {
    return err_since_ms != 0 && now_ms >= err_since_ms &&
           now_ms - err_since_ms >= INST_LISTEN_BROKEN_MS;
}

uint64_t inst_sony_ceiling_ms(uint32_t wait_s) {
    uint64_t want = (uint64_t)wait_s * 1000u + 60u * 1000u;
    if (want < INST_SONY_CEILING_MS) return INST_SONY_CEILING_MS;
    if (want > INST_SONY_CEILING_MAX_MS) return INST_SONY_CEILING_MAX_MS;
    return want;
}

int inst_sony_wedged(uint64_t since_ms, uint64_t now_ms, uint64_t ceiling_ms) {
    return since_ms != 0 && now_ms >= since_ms && now_ms - since_ms >= ceiling_ms;
}

unsigned inst_deadline_left_ms(uint64_t start_ms, uint64_t limit_ms, uint64_t now_ms, unsigned cap_ms) {
    if (now_ms < start_ms) return 0; /* monotonic never goes back: treat it as spent */
    uint64_t used = now_ms - start_ms;
    if (used >= limit_ms) return 0;
    uint64_t left = limit_ms - used;
    return left < cap_ms ? (unsigned)left : cap_ms;
}

uint64_t inst_mono_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    uint64_t ms = (uint64_t)ts.tv_sec * 1000u + (uint64_t)ts.tv_nsec / 1000000u;
    return ms ? ms : 1;
}

void inst_nap_ms(unsigned ms) {
    struct timespec ts = { (time_t)(ms / 1000u), (long)(ms % 1000u) * 1000000L };
    while (nanosleep(&ts, &ts) != 0 && errno == EINTR) {}
}

int inst_slot_take(volatile int *count, int max) {
    if (__sync_add_and_fetch(count, 1) > max) {
        __sync_sub_and_fetch(count, 1);
        return 0;
    }
    return 1;
}

void inst_slot_release(volatile int *count) {
    __sync_sub_and_fetch(count, 1);
}
