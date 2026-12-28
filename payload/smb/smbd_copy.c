/* See smbd_copy.h. */
#include "smbd_copy.h"

#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "smbd_path.h"

typedef struct {
    xfs_t *src;
    xfs_t *dst;
    const copy_opts_t *o;
    copy_progress_t *pr;
    char *failed;
    size_t failed_cap;
    uint8_t *buf;
    size_t chunk;
    /* The destination could not open the part file again where it broke off (a WebDAV server: no
     * partial upload exists): the file is copied again from its start (copy_file). */
    volatile int no_resume;
    /* The source refused a windowed read from the middle (a WebDAV server with no Range, an FTP
     * server with no REST): 1 while that file starts again from its first byte, 2 after, and the
     * rest of the copy reads one chunk after another (copy_file). */
    int window_refused;
} ctx_t;

static void nap(const copy_opts_t *o, unsigned s) {
    if (o && o->sleep_s) o->sleep_s(s);
    else sleep(s);
}

static void note_failed(ctx_t *c, const char *path) {
    size_t n;
    if (!c->failed || !c->failed_cap || c->failed[0]) return;
    n = strlen(path);
    if (n >= c->failed_cap) n = c->failed_cap - 1;
    memcpy(c->failed, path, n);
    c->failed[n] = '\0';
}

static void set_current(copy_progress_t *pr, const char *path) {
    const char *b = smbp_base(path);
    size_t n = strlen(b);
    if (n >= sizeof pr->current) n = sizeof pr->current - 1;
    memcpy(pr->current, b, n);
    pr->current[n] = '\0';
}

/* Asked to stop: read by the copy's two threads while anyone may set it. */
static int cancelled(const ctx_t *c) { return __atomic_load_n(&c->pr->cancel, __ATOMIC_RELAXED); }

/* A failure worth a reconnect: the connection, not the request. */
static int transient(int e) { return e == XE_DISCONNECTED || e == XE_TIMEOUT || e == XE_IO; }

/* After a transient failure on `fs`: reconnect it with backoff. 0 = connected again (try again),
 * else the error to give up with. `tries` counts the attempts already made. */
static int recover(ctx_t *c, xfs_t *fs, int err, int *tries) {
    if (!transient(err) || !fs->ops->reconnect) return err;
    while (*tries < COPY_RETRIES) {
        int rc;
        unsigned wait = 1u << *tries; /* 1, 2, 4 s */
        (*tries)++;
        nap(c->o, wait);
        if (cancelled(c)) return XE_CANCELLED;
        rc = fs->ops->reconnect(fs);
        if (rc == 0) {
            /* both sides of a piped copy may recover at once, each on its own thread */
            (void)__atomic_add_fetch(&c->pr->reconnects, 1, __ATOMIC_RELAXED);
            return 0;
        }
        if (!transient(rc) && rc != XE_UNREACHABLE) return rc;
    }
    return err;
}

/* A copy's own unfinished file ("x.ps5u-part"), left on the source by a copy that was cut off: it
 * is not copied. It was: beside the file it belongs to ("x") it landed on the name that file's
 * copy writes through, which then emptied it and renamed it away, and the folder was reported
 * copied in full with one file fewer. Counted as left out, like a link (a move keeps the source). */
static int is_part(const char *name) {
    size_t n = strlen(name), k = sizeof SMBP_PART_SUFFIX - 1;
    return n > k && strcmp(name + n - k, SMBP_PART_SUFFIX) == 0;
}

/* Left out of a folder copy; count_tree counts each once, the copy pass skips the same ones. */
static int left_out(const ctx_t *c, const char *name, xkind_t kind) {
    return kind == XK_OTHER || is_part(name) || (c->o->skip_mac_metadata && smbp_skip_download(name));
}

/* ---- counting ---- */

static int count_tree(ctx_t *c, const char *path, int depth) {
    void *d = NULL;
    char name[SMBP_NAME_MAX], child[SMBP_PATH_MAX];
    xstat_t st;
    int rc, tries = 0;
    if (depth > COPY_MAX_DEPTH) return XE_TOO_DEEP;
    for (;;) {
        rc = c->src->ops->opendir(c->src, path, &d);
        if (rc == 0) break;
        if (recover(c, c->src, rc, &tries) != 0) {
            note_failed(c, path);
            return rc;
        }
    }
    for (;;) {
        if (cancelled(c)) {
            rc = XE_CANCELLED;
            break;
        }
        rc = c->src->ops->readdir(c->src, d, name, sizeof name, &st);
        if (rc <= 0) break;
        if (left_out(c, name, st.kind)) {
            c->pr->skipped++; /* counted once, here: the copy pass skips the same entries */
            continue;
        }
        if (smbp_join(path, name, child, sizeof child) != 0) {
            rc = XE_BAD_NAME;
            note_failed(c, name);
            break;
        }
        if (st.kind == XK_DIR) {
            /* a sub-folder: the handle stays open while it is counted (depth-bounded) */
            rc = count_tree(c, child, depth + 1);
            if (rc != 0) break;
        } else {
            c->pr->files_total++;
            c->pr->bytes_total += st.size;
        }
    }
    c->src->ops->closedir(c->src, d);
    if (rc < 0) note_failed(c, path);
    return rc < 0 ? rc : 0;
}

/* ---- one file ---- */

static void drop_part(ctx_t *c, const char *part) {
    int rc = c->dst->ops->unlink(c->dst, part);
    /* The server may have dropped just now: one reconnect, then give up (best-effort clean-up). */
    if (transient(rc) && c->dst->ops->reconnect && c->dst->ops->reconnect(c->dst) == 0)
        (void)c->dst->ops->unlink(c->dst, part);
}

/* One read from the source at `*off` into `buf`: the bytes read, 0 at the end, or < 0. A dropped
 * source is reconnected and the file opened again (`*in` is NULL when that failed), then the same
 * offset is read again: nothing is skipped and nothing is read twice into the copy. `stop` (may be
 * NULL) ends the retries early with XE_CANCELLED: the other side of a piped copy gave up. */
static long long read_at(ctx_t *c, const char *sp, void **in, uint8_t *buf, uint64_t off, int *stries, const int *stop) {
    for (;;) {
        long long got = c->src->ops->pread(c->src, *in, buf, c->chunk, off);
        int rc;
        if (got >= 0) return got;
        rc = (int)got;
        c->src->ops->close(c->src, *in);
        *in = NULL;
        if (stop && __atomic_load_n(stop, __ATOMIC_RELAXED)) return XE_CANCELLED;
        if ((rc = recover(c, c->src, rc, stries)) != 0) return rc;
        /* A reconnect of the source leaves the destination handle alone (another side). */
        if ((rc = c->src->ops->open_read(c->src, sp, in)) != 0) {
            *in = NULL;
            return rc;
        }
    }
}

/* Writes all `n` bytes of `buf` at `off`. 0, or < 0 (`*out` is NULL when the handle went with a
 * dropped destination that did not come back). A reconnect opens the part file again without
 * truncating it and writes the rest at its own offset. */
static int write_at(ctx_t *c, const char *part, void **out, const uint8_t *buf, size_t n, uint64_t off, int *dtries) {
    size_t put = 0;
    while (put < n) {
        long long w;
        int rc;
        if (cancelled(c)) return XE_CANCELLED;
        w = c->dst->ops->pwrite(c->dst, *out, buf + put, n - put, off + (uint64_t)put);
        if (w < 0) {
            rc = (int)w;
            c->dst->ops->close(c->dst, *out);
            *out = NULL;
            if ((rc = recover(c, c->dst, rc, dtries)) != 0) return rc;
            if ((rc = c->dst->ops->open_write(c->dst, part, 1, out)) != 0) {
                *out = NULL;
                if (rc == XE_NOT_SUPPORTED) c->no_resume = 1;
                return rc;
            }
            continue;
        }
        if (w == 0 || (unsigned long long)w > n - put) return XE_IO;
        put += (size_t)w;
    }
    return 0;
}

/* One file's state while it is copied: both handles, how far it is, and each side's reconnect
 * tries so far. */
typedef struct {
    const char *sp;
    const char *part;
    void *in;
    void *out;
    uint64_t off;
    int stries;
    int dtries;
} file_t;

/* Read a chunk, write it, on this thread. 0 = the whole file is copied, 1 = `limit` bytes (when
 * not 0) were copied and there may be more, < 0 = an error. */
static int pump_serial(ctx_t *c, file_t *f, uint64_t limit) {
    uint64_t did = 0;
    for (;;) {
        long long got;
        int rc;
        if (cancelled(c)) return XE_CANCELLED;
        if (limit && did >= limit) return 1;
        got = read_at(c, f->sp, &f->in, c->buf, f->off, &f->stries, NULL);
        if (got < 0) return (int)got;
        if (got == 0) return 0;
        if ((size_t)got > c->chunk) return XE_IO;
        if ((rc = write_at(c, f->part, &f->out, c->buf, (size_t)got, f->off, &f->dtries)) != 0) return rc;
        f->off += (uint64_t)got;
        c->pr->bytes_done += (uint64_t)got;
        did += (uint64_t)got;
    }
}

/* ---- one file, piped (#1001) ----
 *
 * A big file is read by one thread and written by another, so the next read from the share is
 * already on its way while a chunk goes to the disk (a copy was read, then write, then read: each
 * waited for the other). The reader fills COPY_PIPE_DEPTH buffers of one chunk each, in file
 * order, and waits when all are full: memory stays bounded however slow the destination is.
 *
 * Who owns what while the reader runs: the reader alone touches the source (its handle, its
 * reconnects, its tries); the writer (the copy's own thread) alone touches the destination. The
 * ring's bookkeeping is under `mu`. A slot is filled by the reader only while it is free and
 * handed over by `count`; the writer gives it back only after its bytes are written, so a chunk
 * is never overwritten before it is on the disk, and chunks are written in the order they were
 * read, each at the offset it was read from. */

typedef struct {
    ctx_t *c;
    file_t *f;
    pthread_mutex_t mu;
    pthread_cond_t cv;
    uint8_t *buf[COPY_PIPE_DEPTH];
    size_t len[COPY_PIPE_DEPTH];
    uint64_t at[COPY_PIPE_DEPTH];
    unsigned head;  /* the oldest filled slot */
    unsigned count; /* filled slots */
    int eof;        /* the reader reached the end of the file */
    int rerr;       /* the reader's error */
    int stop;       /* the writer is done or gave up: the reader ends */
} pipe_t;

static void *pipe_reader(void *arg) {
    pipe_t *p = arg;
    ctx_t *c = p->c;
    file_t *f = p->f;
    int err = 0;
    if (c->o->thread_start) c->o->thread_start();
    for (;;) {
        unsigned slot;
        long long got;
        pthread_mutex_lock(&p->mu);
        while (p->count == COPY_PIPE_DEPTH && !p->stop) pthread_cond_wait(&p->cv, &p->mu);
        if (p->stop) {
            pthread_mutex_unlock(&p->mu);
            return NULL;
        }
        slot = (p->head + p->count) % COPY_PIPE_DEPTH;
        pthread_mutex_unlock(&p->mu);
        if (cancelled(c)) {
            err = XE_CANCELLED;
            break;
        }
        got = read_at(c, f->sp, &f->in, p->buf[slot], f->off, &f->stries, &p->stop);
        if (got < 0) {
            err = (int)got;
            break;
        }
        if ((size_t)got > c->chunk) {
            err = XE_IO;
            break;
        }
        pthread_mutex_lock(&p->mu);
        if (got == 0) {
            p->eof = 1;
        } else {
            p->len[slot] = (size_t)got;
            p->at[slot] = f->off;
            p->count++;
        }
        pthread_cond_signal(&p->cv);
        pthread_mutex_unlock(&p->mu);
        if (got == 0) return NULL;
        f->off += (uint64_t)got;
    }
    pthread_mutex_lock(&p->mu);
    p->rerr = err;
    pthread_cond_signal(&p->cv);
    pthread_mutex_unlock(&p->mu);
    return NULL;
}

/* The rest of the file from f->off, read ahead by a second thread. 0 = the whole file is copied,
 * < 0 = an error, 1 = the pipe could not be set up (no memory, no thread): nothing was read or
 * written and the caller goes on by itself. */
static int pump_piped(ctx_t *c, file_t *f) {
    pipe_t *p;
    pthread_attr_t at;
    pthread_t th;
    unsigned i;
    int rc = 0, made;
    p = calloc(1, sizeof *p);
    if (!p) return 1;
    p->c = c;
    p->f = f;
    p->buf[0] = c->buf; /* the copy's own chunk is one of the ring's */
    for (i = 1; i < COPY_PIPE_DEPTH; i++) {
        p->buf[i] = malloc(c->chunk);
        if (!p->buf[i]) break;
    }
    if (i < COPY_PIPE_DEPTH || pthread_mutex_init(&p->mu, NULL) != 0) {
        while (i-- > 1) free(p->buf[i]);
        free(p);
        return 1;
    }
    if (pthread_cond_init(&p->cv, NULL) != 0) {
        pthread_mutex_destroy(&p->mu);
        for (i = 1; i < COPY_PIPE_DEPTH; i++) free(p->buf[i]);
        free(p);
        return 1;
    }
    pthread_attr_init(&at);
    pthread_attr_setstacksize(&at, COPY_READER_STACK);
    made = pthread_create(&th, &at, pipe_reader, p) == 0;
    pthread_attr_destroy(&at);
    if (!made) {
        rc = 1;
    } else {
        for (;;) {
            unsigned slot;
            pthread_mutex_lock(&p->mu);
            while (p->count == 0 && !p->eof && !p->rerr) pthread_cond_wait(&p->cv, &p->mu);
            if (p->rerr) {
                /* what was read before the failure is not worth writing: the part file goes */
                rc = p->rerr;
                pthread_mutex_unlock(&p->mu);
                break;
            }
            if (p->count == 0) { /* the end, and every chunk before it is written */
                pthread_mutex_unlock(&p->mu);
                break;
            }
            slot = p->head;
            pthread_mutex_unlock(&p->mu);
            if (cancelled(c)) {
                rc = XE_CANCELLED;
                break;
            }
            /* len/at of a filled slot are the writer's until it gives the slot back */
            if ((rc = write_at(c, f->part, &f->out, p->buf[slot], p->len[slot], p->at[slot], &f->dtries)) != 0) break;
            c->pr->bytes_done += (uint64_t)p->len[slot];
            pthread_mutex_lock(&p->mu);
            p->head = (p->head + 1) % COPY_PIPE_DEPTH;
            p->count--;
            pthread_cond_signal(&p->cv);
            pthread_mutex_unlock(&p->mu);
        }
        /* The reader ends at its next look (after the read it may be in: bounded by the
         * share's own timeout), and only then is the source this thread's again. */
        pthread_mutex_lock(&p->mu);
        __atomic_store_n(&p->stop, 1, __ATOMIC_RELAXED);
        pthread_cond_signal(&p->cv);
        pthread_mutex_unlock(&p->mu);
        pthread_join(th, NULL);
    }
    pthread_cond_destroy(&p->cv);
    pthread_mutex_destroy(&p->mu);
    for (i = 1; i < COPY_PIPE_DEPTH; i++) free(p->buf[i]);
    free(p);
    return rc;
}

/* ---- one file, many reads at once (#1017) ----
 *
 * One read at a time leaves the line idle between reads (a round trip, and the server's own disk),
 * however the writes overlap. A source that can (read_window) gets up to its runtime window's slots of reads in
 * flight on its one connection, each one block long at its own offset, from a second thread;
 * answers come back in any order and the copy's own thread writes the blocks front to back.
 *
 * Blocks are numbered from where the window starts, never wrapping: block n lives in ring slot
 * n % slots and covers [start + n * bs, start + (n + 1) * bs). The reader owns every block
 * from `rready` on (state, fill, its read); the writer owns [whead, rready), handed over complete
 * and in order (only the file's last block may be short). Block n is started only once block
 * n - slots is written, so the ring is all the memory however slow either side is.
 *
 * A short answer asks again for the rest of that block at its own offset; an answer of 0 is the
 * end of the file there (later blocks are dropped). A failed read stops new ones; once the reads in
 * flight are in, a dropped connection is reconnected, the file opened again, and every block not
 * yet complete is asked for again: nothing is skipped and nothing is written twice. */

enum { WB_TODO = 0, WB_FLIGHT, WB_FULL };

typedef struct {
    ctx_t *c;
    file_t *f;
    pthread_mutex_t mu;
    pthread_cond_t cv;
    unsigned slots; /* runtime ring slots, 1..COPY_WIN_MAX */
    uint8_t *mem; /* slots blocks of bs bytes */
    size_t bs;
    uint64_t start;               /* the offset of block 0 */
    int st[COPY_WIN_MAX];      /* the reader's */
    size_t fill[COPY_WIN_MAX]; /* the reader's; the writer reads it once the block is handed over */
    int last[COPY_WIN_MAX];    /* likewise: the file ends with this block */
    xread_t rq[COPY_WIN_MAX];  /* the reader's */
    uint64_t rready;              /* under mu: blocks handed to the writer */
    uint64_t whead;               /* under mu: blocks written */
    int rerr;                     /* under mu: the reader's error */
    int rdone;                    /* under mu: the reader has ended */
    int stop;                     /* under mu: the writer is done or gave up */
} win_t;

static int win_start(win_t *w, uint64_t n) {
    unsigned b = (unsigned)(n % w->slots);
    xread_t *r = &w->rq[b];
    int rc;
    r->buf = w->mem + (size_t)b * w->bs + w->fill[b];
    r->len = w->bs - w->fill[b];
    r->off = w->start + n * (uint64_t)w->bs + w->fill[b];
    r->got = 0;
    r->done = 0;
    rc = w->c->src->ops->read_start(w->c->src, w->f->in, r);
    if (rc == 0) w->st[b] = WB_FLIGHT;
    return rc;
}

static void *win_reader(void *arg) {
    win_t *w = arg;
    ctx_t *c = w->c;
    file_t *f = w->f;
    xfs_t *src = c->src;
    uint64_t first = 0, tail = 0, eofn = UINT64_MAX, n;
    unsigned inflight = 0;
    int err = 0, rc;
    if (c->o->thread_start) c->o->thread_start();
    for (;;) {
        uint64_t whead, nf;
        int stop, busy = 0;
        pthread_mutex_lock(&w->mu);
        stop = w->stop;
        whead = w->whead;
        pthread_mutex_unlock(&w->mu);
        if (!err && (stop || cancelled(c))) err = XE_CANCELLED;
        if (!err) {
            /* what came back short or failed first, oldest first; then new blocks while the ring
             * has room */
            for (n = first; n < tail && n < eofn && !busy && !err; n++) {
                if (w->st[n % w->slots] != WB_TODO) continue;
                rc = win_start(w, n);
                if (rc == 1) busy = 1;
                else if (rc < 0) err = rc;
                else inflight++;
            }
            while (!busy && !err && eofn == UINT64_MAX && tail - whead < w->slots) {
                unsigned b = (unsigned)(tail % w->slots);
                w->st[b] = WB_TODO;
                w->fill[b] = 0;
                w->last[b] = 0;
                rc = win_start(w, tail);
                tail++;
                if (rc == 1) busy = 1;
                else if (rc < 0) err = rc;
                else inflight++;
            }
        }
        if (inflight == 0) {
            if (err) {
                /* Everything asked for is in. A dropped connection: back, the file open again,
                 * and the blocks not yet complete are asked for again at their own offsets. */
                if (err == XE_CANCELLED || !transient(err)) break;
                c->src->ops->close(c->src, f->in);
                f->in = NULL;
                pthread_mutex_lock(&w->mu);
                stop = w->stop;
                pthread_mutex_unlock(&w->mu);
                if (stop) {
                    err = XE_CANCELLED;
                    break;
                }
                if ((rc = recover(c, src, err, &f->stries)) != 0) {
                    err = rc;
                    break;
                }
                if ((rc = src->ops->open_read(src, f->sp, &f->in)) != 0) {
                    f->in = NULL;
                    err = rc;
                    break;
                }
                err = 0;
                continue;
            }
            if (eofn != UINT64_MAX && first > eofn) break; /* the last block is handed over */
            if (busy) {
                err = XE_IO; /* "not now" with nothing in flight would never change */
                continue;
            }
            /* every slot holds a block the writer has not written yet */
            pthread_mutex_lock(&w->mu);
            while (!w->stop && tail - w->whead >= w->slots) pthread_cond_wait(&w->cv, &w->mu);
            pthread_mutex_unlock(&w->mu);
            continue;
        }
        rc = src->ops->read_wait(src);
        for (n = first; n < tail; n++) {
            unsigned b = (unsigned)(n % w->slots);
            xread_t *r = &w->rq[b];
            if (w->st[b] != WB_FLIGHT || !r->done) continue;
            inflight--;
            w->st[b] = WB_TODO;
            if (r->got < 0) {
                if (!err) err = (int)r->got;
            } else if ((unsigned long long)r->got > r->len) {
                if (!err) err = XE_IO;
            } else if (r->got == 0) {
                if (n < eofn) eofn = n; /* the file ends in this block, after what it holds */
            } else {
                w->fill[b] += (size_t)r->got;
                if (w->fill[b] == w->bs) w->st[b] = WB_FULL;
            }
        }
        if (rc < 0 && !err) err = rc;
        /* the complete blocks go to the writer in order, up to and with the last one */
        for (nf = first; nf < tail; nf++) {
            unsigned b = (unsigned)(nf % w->slots);
            if (nf == eofn) {
                w->last[b] = 1;
                nf++;
                break;
            }
            if (w->st[b] != WB_FULL) break;
        }
        if (nf != first) {
            first = nf;
            pthread_mutex_lock(&w->mu);
            w->rready = first;
            pthread_cond_broadcast(&w->cv);
            pthread_mutex_unlock(&w->mu);
        }
    }
    pthread_mutex_lock(&w->mu);
    if (err) w->rerr = err;
    w->rdone = 1;
    pthread_cond_broadcast(&w->cv);
    pthread_mutex_unlock(&w->mu);
    return NULL;
}

/* The rest of the file from f->off, with up to the runtime window's slots of `bs`-byte reads in flight.
 * 0 = the whole file is copied, < 0 = an error, 1 = it could not be set up (no memory, no thread):
 * nothing was read or written and the caller goes on another way. */
static int pump_window(ctx_t *c, file_t *f, size_t bs) {
    win_t *w;
    pthread_attr_t at;
    pthread_t th;
    unsigned slots;
    int rc = 0, made;
    slots = copy_window_slots(c->o->window_blocks);
    /* Keep the ring bounded too if a source reports an unexpectedly large read window. */
    if (bs == 0 || slots > COPY_WIN_MAX || bs > COPY_CHUNK_MAX || bs > SIZE_MAX / slots) return 1;
    w = calloc(1, sizeof *w);
    if (!w) return 1;
    w->c = c;
    w->f = f;
    w->bs = bs;
    w->start = f->off;
    w->slots = slots;
    w->mem = malloc(bs * slots);
    if (!w->mem || pthread_mutex_init(&w->mu, NULL) != 0) {
        free(w->mem);
        free(w);
        return 1;
    }
    if (pthread_cond_init(&w->cv, NULL) != 0) {
        pthread_mutex_destroy(&w->mu);
        free(w->mem);
        free(w);
        return 1;
    }
    pthread_attr_init(&at);
    pthread_attr_setstacksize(&at, COPY_READER_STACK);
    made = pthread_create(&th, &at, win_reader, w) == 0;
    pthread_attr_destroy(&at);
    if (!made) {
        rc = 1;
    } else {
        for (;;) {
            uint64_t n, k = 1;
            unsigned b;
            size_t len;
            int last;
            pthread_mutex_lock(&w->mu);
            while (w->whead == w->rready && !w->rerr && !w->rdone) pthread_cond_wait(&w->cv, &w->mu);
            if (w->rerr) {
                /* what was read before the failure is not worth writing: the part file goes */
                rc = w->rerr;
                pthread_mutex_unlock(&w->mu);
                break;
            }
            if (w->whead == w->rready) { /* the reader ended short of the file's end: never expected */
                rc = XE_IO;
                pthread_mutex_unlock(&w->mu);
                break;
            }
            /* blocks side by side in the ring go to the disk in one write, up to a chunk */
            n = w->whead;
            b = (unsigned)(n % w->slots);
            len = w->fill[b];
            last = w->last[b];
            while (!last && n + k < w->rready && b + k < w->slots && len + bs <= c->chunk) {
                len += w->fill[b + k];
                last = w->last[b + k];
                k++;
            }
            pthread_mutex_unlock(&w->mu);
            if (cancelled(c)) {
                rc = XE_CANCELLED;
                break;
            }
            rc = write_at(c, f->part, &f->out, w->mem + (size_t)b * bs, len, w->start + n * (uint64_t)bs, &f->dtries);
            if (rc != 0) break;
            c->pr->bytes_done += (uint64_t)len;
            pthread_mutex_lock(&w->mu);
            w->whead += k;
            pthread_cond_broadcast(&w->cv);
            pthread_mutex_unlock(&w->mu);
            if (last) break;
        }
        /* The reader stops asking, waits for what it asked for (bounded by the share's own
         * timeout) and ends; only then are the source and the ring this thread's again. */
        pthread_mutex_lock(&w->mu);
        w->stop = 1;
        pthread_cond_broadcast(&w->cv);
        pthread_mutex_unlock(&w->mu);
        pthread_join(th, NULL);
    }
    pthread_cond_destroy(&w->cv);
    pthread_mutex_destroy(&w->mu);
    free(w->mem);
    free(w);
    return rc;
}

/* The block size of a source that reads several blocks at once (0: it cannot). */
static size_t win_block(xfs_t *src) {
    if (!src->ops->read_window || !src->ops->read_start || !src->ops->read_wait) return 0;
    return src->ops->read_window(src);
}

/* `size`: the source's size as listed (it only picks the way the file is read; the copy goes on
 * to the file's real end whatever it says). */
static int copy_file(ctx_t *c, const char *sp, const char *dp, uint64_t size) {
    char part[SMBP_PATH_MAX];
    file_t f;
    xstat_t ds;
    size_t bs;
    int rc, existed = 0, restarts = 0;
    uint64_t base = c->pr->bytes_done;

    set_current(c->pr, sp);
    rc = c->dst->ops->stat(c->dst, dp, &ds);
    if (rc == 0) {
        if (ds.kind == XK_DIR) return XE_IS_DIR;
        if (!c->o->overwrite) return XE_EXISTS;
        existed = 1;
    } else if (rc != XE_NOT_FOUND) {
        return rc;
    }
    if (smbp_part_name(dp, part, sizeof part) != 0) return XE_BAD_NAME;

restart:
    memset(&f, 0, sizeof f);
    f.sp = sp;
    f.part = part;
    for (;;) {
        rc = c->src->ops->open_read(c->src, sp, &f.in);
        if (rc == 0) break;
        if ((rc = recover(c, c->src, rc, &f.stries)) != 0) return rc;
    }
    for (;;) {
        rc = c->dst->ops->open_write(c->dst, part, 0, &f.out);
        if (rc == 0) break;
        if ((rc = recover(c, c->dst, rc, &f.dtries)) != 0) {
            c->src->ops->close(c->src, f.in);
            return rc;
        }
    }

    /* A file longer than one block of a source that reads several at once is read that way from
     * its first byte (#1017). Otherwise a small file is copied here, and one that goes on past its
     * first chunks gets a reader of its own (a thread per small file would cost more than it
     * saves). The two sides must be two connections: one connection is not shared between
     * threads. A window or a reader that cannot be set up (1) leaves the file to the next way. */
    if (c->o->no_pipe || c->src == c->dst) {
        rc = pump_serial(c, &f, 0);
    } else {
        rc = 1;
        if (!c->o->no_window && !c->window_refused && (bs = win_block(c->src)) != 0 && size > bs) {
            rc = pump_window(c, &f, bs);
            if (rc == XE_NOT_SUPPORTED) c->window_refused = 1;
        }
        if (rc == 1) rc = pump_serial(c, &f, (uint64_t)c->chunk * COPY_PIPE_AFTER);
        if (rc == 1) rc = pump_piped(c, &f);
        if (rc == 1) rc = pump_serial(c, &f, 0);
    }
    if (rc != 0) goto fail;

    /* every byte is read: the source's answer to its close changes nothing (turned off with the
     * rest: no_pipe is the copy exactly as it was) */
    if (c->src->ops->close_read && !c->o->no_pipe) c->src->ops->close_read(c->src, f.in);
    else c->src->ops->close(c->src, f.in);
    f.in = NULL;
    rc = c->dst->ops->close(c->dst, f.out);
    f.out = NULL;
    if (rc != 0) goto fail;
    rc = c->dst->ops->rename(c->dst, part, dp, existed);
    if (rc != 0) goto fail;
    c->pr->files_done++;
    return 0;

fail:
    if (f.in) c->src->ops->close(c->src, f.in);
    if (f.out) c->dst->ops->close(c->dst, f.out);
    if (c->window_refused == 1 && !cancelled(c)) {
        /* reads from the middle refused: the file again from its start, one read after another */
        c->window_refused = 2;
        c->pr->bytes_done = base;
        goto restart;
    }
    if (c->no_resume && restarts < COPY_RETRIES && !cancelled(c)) {
        /* a destination that cannot go on from where it broke: the file again, from its start */
        c->no_resume = 0;
        restarts++;
        c->pr->bytes_done = base;
        goto restart;
    }
    c->no_resume = 0;
    drop_part(c, part);
    return rc;
}

/* ---- a folder ---- */

typedef struct {
    char *name;
    xkind_t kind;
    uint64_t size; /* as listed (copy_file) */
} entry_t;

static void free_entries(entry_t *v, size_t n) {
    size_t i;
    for (i = 0; i < n; i++) free(v[i].name);
    free(v);
}

/* The folder's entries (links and other specials left out), read in full before any is copied so
 * no directory handle stays open across the copy. */
static int read_entries(ctx_t *c, const char *path, entry_t **out, size_t *count) {
    entry_t *v = NULL;
    size_t n = 0, cap = 0;
    void *d = NULL;
    char name[SMBP_NAME_MAX];
    xstat_t st;
    int rc, tries = 0;
    *out = NULL;
    *count = 0;
    for (;;) {
        rc = c->src->ops->opendir(c->src, path, &d);
        if (rc == 0) break;
        if ((rc = recover(c, c->src, rc, &tries)) != 0) return rc;
    }
    for (;;) {
        rc = c->src->ops->readdir(c->src, d, name, sizeof name, &st);
        if (rc <= 0) break;
        if (left_out(c, name, st.kind)) continue;
        if (n == cap) {
            size_t nc = cap ? cap * 2 : 64;
            entry_t *nv;
            /* up to the limit itself: doubling stepped from 65 536 past 100 000, so a folder of
             * 65 537 files was refused as "out of memory" */
            if (cap >= COPY_DIR_ENTRIES_MAX) {
                rc = XE_NOMEM;
                break;
            }
            if (nc > COPY_DIR_ENTRIES_MAX) nc = COPY_DIR_ENTRIES_MAX;
            nv = realloc(v, nc * sizeof *nv);
            if (!nv) {
                rc = XE_NOMEM;
                break;
            }
            v = nv;
            cap = nc;
        }
        v[n].name = strdup(name);
        if (!v[n].name) {
            rc = XE_NOMEM;
            break;
        }
        v[n].kind = st.kind;
        v[n].size = st.size;
        n++;
    }
    c->src->ops->closedir(c->src, d);
    if (rc < 0) {
        free_entries(v, n);
        return rc;
    }
    *out = v;
    *count = n;
    return 0;
}

static int copy_dir(ctx_t *c, const char *sp, const char *dp, int depth) {
    entry_t *v = NULL;
    size_t n = 0, i;
    xstat_t ds;
    int rc, tries = 0;
    if (depth > COPY_MAX_DEPTH) return XE_TOO_DEEP;
    rc = c->dst->ops->stat(c->dst, dp, &ds);
    if (rc == 0) {
        if (ds.kind != XK_DIR) {
            note_failed(c, dp);
            return XE_NOT_DIR;
        }
        if (depth == 0 && !c->o->overwrite) return XE_EXISTS;
    } else if (rc == XE_NOT_FOUND) {
        for (;;) {
            rc = c->dst->ops->mkdir(c->dst, dp);
            if (rc == 0) break;
            if ((rc = recover(c, c->dst, rc, &tries)) != 0) {
                note_failed(c, dp);
                return rc;
            }
        }
    } else {
        note_failed(c, dp);
        return rc;
    }
    rc = read_entries(c, sp, &v, &n);
    if (rc != 0) {
        note_failed(c, sp);
        return rc;
    }
    for (i = 0; i < n && rc == 0; i++) {
        char s2[SMBP_PATH_MAX], d2[SMBP_PATH_MAX];
        if (cancelled(c)) {
            rc = XE_CANCELLED;
            break;
        }
        if (smbp_join(sp, v[i].name, s2, sizeof s2) != 0 || smbp_join(dp, v[i].name, d2, sizeof d2) != 0) {
            note_failed(c, v[i].name);
            rc = XE_BAD_NAME;
            break;
        }
        if (v[i].kind == XK_DIR) {
            rc = copy_dir(c, s2, d2, depth + 1);
        } else {
            rc = copy_file(c, s2, d2, v[i].size);
            if (rc != 0) note_failed(c, s2);
        }
    }
    free_entries(v, n);
    return rc;
}

int copy_run(xfs_t *src, const char *src_path, xfs_t *dst, const char *dst_path, const copy_opts_t *opts,
             copy_progress_t *pr, char *failed, size_t failed_cap) {
    ctx_t c;
    xstat_t st;
    char parent[SMBP_PATH_MAX];
    uint64_t free_b = 0;
    size_t sc, dc;
    int rc;
    memset(&c, 0, sizeof c);
    c.src = src;
    c.dst = dst;
    c.o = opts;
    c.pr = pr;
    c.failed = failed;
    c.failed_cap = failed_cap;
    if (failed && failed_cap) failed[0] = '\0';

    rc = src->ops->stat(src, src_path, &st);
    if (rc != 0) {
        note_failed(&c, src_path);
        return rc;
    }
    if (st.kind == XK_OTHER) return XE_BAD_REQUEST;

    pr->scanning = 1;
    if (st.kind == XK_DIR) {
        rc = count_tree(&c, src_path, 0);
    } else {
        pr->files_total = 1;
        pr->bytes_total = st.size;
    }
    pr->scanning = 0;
    if (rc != 0) return rc;
    if (pr->cancel) return XE_CANCELLED;

    smbp_parent(dst_path, parent, sizeof parent);
    if (dst->ops->free_space && dst->ops->free_space(dst, parent, &free_b) == 0 &&
        free_b < pr->bytes_total + opts->space_margin)
        return XE_NO_SPACE;

    sc = src->ops->chunk ? src->ops->chunk(src) : 0;
    dc = dst->ops->chunk ? dst->ops->chunk(dst) : 0;
    c.chunk = COPY_CHUNK_MAX;
    if (sc && sc < c.chunk) c.chunk = sc;
    if (dc && dc < c.chunk) c.chunk = dc;
    c.buf = malloc(c.chunk);
    if (!c.buf) return XE_NOMEM;

    if (st.kind == XK_DIR) {
        rc = copy_dir(&c, src_path, dst_path, 0);
    } else {
        rc = copy_file(&c, src_path, dst_path, st.size);
        if (rc != 0) note_failed(&c, src_path);
    }
    free(c.buf);
    return rc;
}

/* ---- removal ---- */

static int remove_rec(xfs_t *fs, const char *path, copy_progress_t *pr, int depth) {
    xstat_t st;
    void *d = NULL;
    char name[SMBP_NAME_MAX];
    int rc;
    if (depth > COPY_MAX_DEPTH) return XE_TOO_DEEP;
    if (pr && pr->cancel) return XE_CANCELLED;
    rc = fs->ops->stat(fs, path, &st);
    if (rc != 0) return rc;
    if (st.kind != XK_DIR) return fs->ops->unlink(fs, path);
    /* Delete children, re-opening the folder after each batch: a listing is never iterated while
     * entries are removed from it. */
    for (;;) {
        char (*names)[SMBP_NAME_MAX];
        size_t n = 0, i;
        names = malloc(64 * sizeof *names);
        if (!names) return XE_NOMEM;
        rc = fs->ops->opendir(fs, path, &d);
        if (rc != 0) {
            free(names);
            return rc;
        }
        while (n < 64 && (rc = fs->ops->readdir(fs, d, name, sizeof name, &st)) > 0) memcpy(names[n++], name, sizeof name);
        fs->ops->closedir(fs, d);
        if (rc < 0) {
            free(names);
            return rc;
        }
        if (n == 0) {
            free(names);
            break;
        }
        {
            size_t removed = 0;
            for (i = 0; i < n; i++) {
                char child[SMBP_PATH_MAX];
                if (smbp_join(path, names[i], child, sizeof child) != 0) {
                    free(names);
                    return XE_BAD_NAME;
                }
                rc = remove_rec(fs, child, pr, depth + 1);
                if (rc == 0) removed++;
                else if (rc != XE_NOT_FOUND) {
                    free(names);
                    return rc;
                }
            }
            free(names);
            /* The listing keeps naming entries that stat / unlink say are not there (a server
             * whose listing and namespace disagree): a pass that removed nothing would repeat
             * forever, so it is a failure. */
            if (removed == 0) return XE_IO;
        }
    }
    return fs->ops->rmdir(fs, path);
}

int copy_remove_tree(xfs_t *fs, const char *path, copy_progress_t *pr) { return remove_rec(fs, path, pr, 0); }
