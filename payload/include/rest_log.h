#ifndef PS5UPLOAD_REST_LOG_H
#define PS5UPLOAD_REST_LOG_H
/* The helper's log while the console goes to rest or wakes (#1454): kept in memory, not on the drive.
 *
 * stdout and stderr are stderr.log itself, unbuffered: any fprintf anywhere is a write to the internal
 * drive, and around a rest the drive refuses writes. While the log is held, fd 1 and 2 are a pipe that
 * never blocks a writer; power_phase.c drains it on each poll into a bounded buffer here, and writes
 * everything to the file, in order, once the console has settled. The rest of the time nothing sits
 * between a line and the file, so a crash loses no more than before.
 *
 * What is lost: held lines when the process is killed or the console dies while they are held, and
 * lines past the buffer (counted) or past the pipe between two drains (noticed, not counted). */
#include <stddef.h>
#include <string.h>

/* A false alarm holds the log for up to 8 minutes (PP_TAILNET_HOLD_MAX_S). */
#define REST_LOG_CAP (128u * 1024u)

typedef struct {
    char *p;
    size_t cap, len;
    unsigned lost; /* whole lines that did not fit */
    int full;      /* nothing more is taken: what is kept has no hole in it */
} rest_buf_t;

static inline unsigned rest_buf_lines(const char *s, size_t n) {
    unsigned k = 0;
    while (n--) k += *s++ == '\n';
    return k;
}

/* Adds text. What does not fit is cut at the end of a line, and from then on everything is counted as
 * lost: the start of the episode is kept whole. */
static inline void rest_buf_add(rest_buf_t *b, const char *s, size_t n) {
    size_t room = b->cap - b->len, take = n;
    if (b->full) take = 0;
    else if (n > room) {
        b->full = 1;
        for (take = room; take > 0 && s[take - 1] != '\n'; take--) {}
    }
    memcpy(b->p + b->len, s, take);
    b->len += take;
    b->lost += rest_buf_lines(s + take, n - take);
}

/* fd 2 is the log file: remember it (again after a rotation), and make the pipe once. Until this was
 * called, holding does nothing. 0, or -1 (then nothing is ever held). Not while held. */
int rest_log_init(void);
/* From here on fd 1 and 2 go to memory. Nothing is opened: it works with no descriptor free. */
void rest_log_hold(void);
/* Takes what is in the pipe into the buffer. Called every few seconds while held. */
void rest_log_drain(void);
/* A line of the caller's own, in order with the others: 1 when it was kept, 0 when the log is not held
 * (the caller writes it itself). */
int rest_log_add(const char *line, size_t n);
/* Writes everything to the file and puts fd 1 and 2 back. *lost: lines that did not fit, *burst: 1 when
 * more came at once than the pipe takes (told once per run). Returns the bytes written, 0 when it was not held. */
size_t rest_log_release(unsigned *lost, int *burst);
/* The log file's descriptor, held or not. */
int rest_log_fd(void);
/* From a fatal signal handler (async-signal-safe): the held text and whatever follows go to the file. */
void rest_log_crash(void);

#endif
