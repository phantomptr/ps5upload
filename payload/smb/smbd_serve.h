/* Stream install from a network share (#1073): the SMB daemon serves one package on the share to
 * Sony's installer over HTTP on the console's loopback, the way the PC app's Stream & Install
 * serves it from the computer. The package is never copied to the console first.
 *
 *   Sony's installer --GET + Range--> 127.0.0.1:<random port>/<session>/<name>.pkg (here)
 *                                         | block cache (head and tail kept), read-ahead
 *                                         v
 *                                     the share, through the session's own SMB connection
 *
 * Rules:
 * - The last block is read before serve_start answers: a server that cannot read from the middle
 *   fails there (the helper copies the package in instead), never after Sony has it. Mid-install, such
 *   a refusal (XE_NOT_SUPPORTED) fails the session at once; other read errors are tried again.
 * - One session at a time (the console installs one package at a time); a new one ends the old.
 * - Requests and answers use the installer daemon's HTTP code (installer/http_range.c), and what
 *   Sony has read is counted with its exact merged-interval coverage (installer/jobs.h): progress
 *   and "Sony has every byte" come from that, never from what was read ahead (memory: a sum of
 *   bytes sent counts re-reads and ended a session early, and Sony's next request got a 410).
 * - Never a short body: a read from the share that fails waits, reconnects (when the side can) and
 *   tries again, while the answer stays open; only a session that is stopped, or that could not
 *   read for SERVE_RETRY_S, hangs up.
 * - The cache holds SERVE_BLOCK-sized blocks, at most cache_bytes in all (about 64 MiB). The block
 *   at the start and the last blocks are never dropped: Sony reads the end of a package first and
 *   comes back to its first 64 KiB again and again.
 * - When a session ends the daemon logs one line: bytes, seconds, MiB/s, requests, reconnects, the
 *   average read of a block from the share and how long Sony waited on the share in all.
 * - A session ends by itself: SERVE_DONE_IDLE_S after Sony read every byte and asked for nothing
 *   more, or SERVE_STALL_S with no request at all; serve_stop ends it at once. While one lives the
 *   daemon does not exit for idleness (serve_active).
 *
 * The share side is an xfs_t (smbd_copy.h): the daemon passes the server's connection (SMB, FTP, FTPS,
 * WebDAV or SFTP), the host test the
 * local filesystem behind a wrapper that fails on cue (payload/tests/smbd_serve_selftest.c). */
#ifndef PS5UPLOAD_SMBD_SERVE_H
#define PS5UPLOAD_SMBD_SERVE_H

#include <stddef.h>
#include <stdint.h>

#include "smbd_copy.h"
#include "smbd_json.h"

#define SERVE_BLOCK (1024u * 1024u)
#define SERVE_CACHE_BYTES (64u * 1024u * 1024u)
#define SERVE_TAIL_BLOCKS 2u     /* the last blocks, kept with the first */
#define SERVE_READAHEAD 32u      /* blocks fetched past the furthest one asked for (at most half the cache) */
#define SERVE_WINDOW 8u          /* reads in flight at once on a side that can (read_window, #1017) */
#define SERVE_WINDOW_MAX 16u
#define SERVE_CONNS_MAX 16
#define SERVE_DONE_IDLE_S 300
#define SERVE_STALL_S 900
#define SERVE_RETRY_S 600        /* a share that cannot be read for this long fails the session */
#define SERVE_NAME_MAX 64
#define SERVE_TAG_MAX 512

/* The stream's read window follows the same setting as a copy: read-ahead off is one read at a time;
 * WebDAV uses its validated concurrent-GET count, other protocols keep SERVE_WINDOW. */
static inline unsigned serve_window_slots(int webdav, int read_ahead, unsigned dav_conns) {
    if (!read_ahead) return 0;
    if (webdav && dav_conns >= 2 && dav_conns <= SERVE_WINDOW_MAX) return dav_conns;
    return SERVE_WINDOW;
}

typedef struct {
    uint32_t block;      /* 0 = SERVE_BLOCK */
    uint32_t cache_bytes; /* 0 = SERVE_CACHE_BYTES */
    int done_idle_s;     /* 0 = SERVE_DONE_IDLE_S */
    int stall_s;         /* 0 = SERVE_STALL_S */
    int retry_s;         /* 0 = SERVE_RETRY_S */
    /* Waits between tries to read again (tests pass a short one). NULL = 1, 2, 4, 8 s. */
    unsigned (*backoff_ms)(unsigned attempt);
    unsigned readahead;  /* 0 = SERVE_READAHEAD; never more than half the cache's blocks */
    /* Reads of the share in flight at once (#1017: Settings' "Faster copy from network shares"),
     * when the side can (read_window: SMB with multi-credit reads, WebDAV); at most
     * SERVE_WINDOW_MAX and half the cache. 0 = one read at a time, as before. A window read that
     * fails is handled as one read failing: the reads still out come in first, then the same
     * wait, reconnect and retry (or the same failure) as one at a time. */
    unsigned window;
    /* What is served instead of the share's bytes (#1140: a package renamed in what Sony reads,
     * pkg_name_plan_stream): called on every block as it comes in from the share, with the block's
     * offset in the file, before anything of it is sent. NULL: the share's bytes as they are. The
     * session takes over overlay_ctx: overlay_free (may be NULL) is called on it when the session
     * ends, also when serve_start fails. */
    void (*overlay)(void *ctx, uint64_t off, void *buf, size_t len);
    void *overlay_ctx;
    void (*overlay_free)(void *ctx);
} serve_opts_t;

typedef struct {
    char id[17];   /* 16 hex */
    uint16_t port;
    uint64_t size;
} serve_info_t;

/* The package header's reader for pkg_info_read over an open file on a share (op_serve). It keeps
 * the first read error in `err`, so a server that cannot read from the middle (no FTP REST, no HTTP
 * Range: XE_NOT_SUPPORTED) is told from a file that is not a package: the header's own reads past
 * offset 0 meet that refusal before serve_start's read of the end does (#1073). */
typedef struct {
    xfs_t *fs;
    void *fh;
    int err; /* 0, or the first negative xerr_t a read gave */
} serve_hdr_t;

/* 0 when `len` bytes at `off` were read into buf, else -1 (a read error is kept in h->err; a file
 * that ends early leaves it 0). */
int serve_hdr_read(void *ctx, uint64_t off, void *buf, size_t len);

/* Start serving `path` on `fs` (which the session takes over: `fs_close` is called on it when the
 * session ends, also when this fails). `name` is the URL's file name ("PPSA01234.pkg", [A-Za-z0-9._-]
 * only); `tag` says what it reads from (the scan refusal compares it: "host|port|share"). The old
 * session, if any, ends first. 0 with *out set, or a negative xerr_t. */
int serve_start(xfs_t *fs, void (*fs_close)(xfs_t *), const char *path, const char *name, const char *tag,
                const serve_opts_t *opts, serve_info_t *out);

/* {"id","state":"serving"|"ended"|"failed","error","covered","total","requests","reconnects",
 *  "idle_s","waiting","port"} of the session `id` (the live one or the last ended one), appended
 * to b. XE_NOT_FOUND when it is neither. */
int serve_status(const char *id, sj_buf_t *b);

/* End session `id` now. XE_NOT_FOUND when it is not the live one. */
int serve_stop(const char *id);

/* 1 while a session lives (the daemon's idle exit waits for it). Ends a session whose time is up
 * first (the daemon calls this every few seconds). */
int serve_active(void);

/* 1 when a live session reads from `tag` and Sony has not read all of it yet. */
int serve_busy_on(const char *tag);

/* 1 while Sony is still reading the live session: it has asked for something, has not read every byte,
 * and stopped asking less than INST_JOB_STALLED_S (or the session's stall_s) ago. A new session would
 * end that install, so the daemon starts none then. */
int serve_being_read(void);

/* The live session as one element of the daemon's job list (no comma), or nothing. 1 written. */
int serve_list(sj_buf_t *b);

/* End any session (the daemon quits). */
void serve_stop_all(void);

/* One line for the log, at the daemon's start: the stack a session's threads are made with, and
 * whether the system takes that size. */
void serve_log_stack(void);

#endif
