/* The kernel log when another process holds /dev/klog.
 *
 * /dev/klog has one reader at a time. A kernel log server payload (a homebrew enabler starts one)
 * holds it and serves the same lines on TCP 127.0.0.1:3232, coloured with ANSI codes. When our
 * own open fails, or reads nothing while such a server listens, the helper reads the log from
 * that port instead: one background connection fills a ring the klog reads drain, so no line is
 * lost between two reads (the server sends only what arrives while a client is connected). */
#ifndef PS5UPLOAD_KLOG_RELAY_H
#define PS5UPLOAD_KLOG_RELAY_H

#include <stddef.h>

#define KLOG_RELAY_PORT 3232
/* Bytes the ring keeps; older ones are dropped. */
#define KLOG_RELAY_RING (64 * 1024)

/* ANSI escape stripping across reads: a sequence can be split between two. */
typedef struct {
    int state; /* 0 text, 1 after ESC, 2 inside CSI (ESC [ ... final byte) */
} klog_ansi_t;

/* Remove ANSI escape sequences from buf[0..len) in place; returns the new length. */
size_t klog_ansi_strip(klog_ansi_t *st, char *buf, size_t len);

/* Whether to read the log from the relay: our open failed (open_failed), or it read nothing
 * (read_n <= 0), and a relay listens (relay_up). A read that returned bytes stays ours. */
int klog_use_relay(int open_failed, long read_n, int relay_up);

/* Whether a kernel log server answers on 127.0.0.1:port (or the relay already runs). Starts the
 * background reader the first time one does. */
int klog_relay_available(void);

/* Move up to cap bytes of what the relay has gathered into buf (oldest first, ANSI stripped).
 * Returns the count; 0 when nothing new arrived. Waits up to wait_ms for the first bytes after
 * the reader started, so the first read is not always empty. */
size_t klog_relay_drain(char *buf, size_t cap, int wait_ms);

/* Tests: the port the relay connects to (default KLOG_RELAY_PORT). */
void klog_relay_set_port(int port);

#endif
