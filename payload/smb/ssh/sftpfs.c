/* See sftpfs.h. One connection, one thread at a time. */
#include "sftpfs.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "sftp_wire.h"
#include "ssh_buf.h"
#include "ssh_crypto.h"
#include "ssh_key.h"

#define RING 1024u          /* request ids in flight at most (a power of two) */
#define GROUPS_MAX 16
#define GP_MAX 64           /* pieces per group */
#define PIECE_DEFAULT 32768u /* every server takes 32 KiB reads and writes */
#define PIECE_MAX (255u * 1024u)
#define WIN_BLOCK (512u * 1024u) /* x COPY_WIN_BLOCKS (8) = 4 MiB in flight: half the channel window */
#define WR_INFLIGHT 64
#define REQ_CAP (2u * SMBP_PATH_MAX + 1024u)

enum { SL_FREE = 0, SL_READ, SL_WRITE, SL_FORGET };

typedef struct {
    uint32_t id;
    uint8_t kind;
    int8_t g;
    uint8_t k;
} slot_t;

typedef struct {
    int used;
    xread_t *r; /* a window read; NULL: a pread waits on this group */
    uint8_t *buf;
    size_t len;
    int np, nd, done;
    long long got;
    uint32_t plen[GP_MAX];
    long long pres[GP_MAX];
} group_t;

typedef struct {
    uint8_t h[SFTP_HANDLE_MAX];
    size_t hl;
} sfh_t;

typedef struct {
    sfh_t fh;
    uint8_t *body; /* the current NAME message */
    size_t blen;
    sshr_t r;
    uint32_t left;
    int eof;
    char path[SMBP_PATH_MAX];
} sdir_t;

typedef struct {
    sftp_conn_t conn;
    char *key_text;
    ssh_userkey_t key;
    int have_key;
    ssh_t *ssh;
    int dead;
    sftp_version_t ver;
    uint32_t rsize, wsize;
    char root[SMBP_PATH_MAX];
    uint32_t next_id;
    size_t pending; /* bytes of the message being looked at */
    slot_t ring[RING];
    unsigned inflight;
    group_t g[GROUPS_MAX];
    unsigned completed;
    int wr_left;
    int wr_err;
    uint8_t req[REQ_CAP];
} sfs_t;

#define SFS(fs) ((sfs_t *)(fs)->impl)

void sftp_conn_clear(sftp_conn_t *c) { ssh_wipe(c->password, sizeof c->password); }

/* ---- messages ---- */

static int dead(sfs_t *s, int e) {
    /* a cancelled wait leaves a message half read or half sent: the connection is done too */
    if (e == XE_TIMEOUT || e == XE_DISCONNECTED || e == XE_IO || e == XE_NOMEM || e == XE_CANCELLED) s->dead = 1;
    return e;
}

static int msg_next(sfs_t *s, uint8_t *type, uint32_t *id, const uint8_t **body, size_t *blen) {
    const uint8_t *p;
    uint32_t len;
    int rc;
    if ((rc = ssh_chan_need(s->ssh, 4, &p)) != 0) return dead(s, rc);
    len = ssh_get_u32(p);
    if (len < 5 || len > SFTP_MSG_MAX) return dead(s, XE_IO);
    if ((rc = ssh_chan_need(s->ssh, 4 + (size_t)len, &p)) != 0) return dead(s, rc);
    s->pending = 4 + (size_t)len;
    *type = p[4];
    if (*type == SFTP_VERSION) {
        *id = 0;
        *body = p + 5;
        *blen = len - 1;
        return 0;
    }
    if (len < 5 + 4) return dead(s, XE_IO);
    *id = ssh_get_u32(p + 5);
    *body = p + 9;
    *blen = len - 5;
    return 0;
}

static int msg_done(sfs_t *s) {
    size_t n = s->pending;
    s->pending = 0;
    return n ? dead(s, ssh_chan_consume(s->ssh, n)) : 0;
}

/* A request: len, type, id, then the caller's fields; *id gets the id. */
static void req_begin(sfs_t *s, sshw_t *w, uint8_t type, uint32_t *id) {
    sshw_init(w, s->req, sizeof s->req);
    sshw_u32(w, 0);
    sshw_u8(w, type);
    *id = s->next_id++;
    sshw_u32(w, *id);
}

static int req_send(sfs_t *s, sshw_t *w, size_t extra) {
    if (w->bad) return XE_BAD_NAME;
    ssh_put_u32(s->req, (uint32_t)(w->len - 4 + extra));
    return dead(s, ssh_chan_write(s->ssh, s->req, w->len));
}

static void group_finish(sfs_t *s, int gi) {
    group_t *g = &s->g[gi];
    long long got = 0;
    int k;
    for (k = 0; k < g->np; k++) {
        if (g->pres[k] < 0) {
            if (k == 0) got = g->pres[k];
            break;
        }
        got += g->pres[k];
        if ((uint64_t)g->pres[k] < g->plen[k]) break; /* short or the end: the rest is asked for again */
    }
    g->got = got;
    g->done = 1;
    if (g->r) {
        g->r->got = got;
        g->r->done = 1;
        g->used = 0;
    }
    s->completed++;
}

/* A reply to a request nobody waits on by id (a read piece, a write, a forgotten close). */
static int dispatch(sfs_t *s, uint8_t type, uint32_t id, const uint8_t *b, size_t bl) {
    slot_t *sl = &s->ring[id & (RING - 1)];
    if (sl->kind == SL_FREE || sl->id != id) return dead(s, XE_IO);
    s->inflight--;
    if (sl->kind == SL_FORGET) {
        sl->kind = SL_FREE;
        return 0;
    }
    if (sl->kind == SL_WRITE) {
        uint32_t code;
        sl->kind = SL_FREE;
        s->wr_left--;
        if (type != SFTP_STATUS || sftp_status_parse(b, bl, &code) != 0) return dead(s, XE_IO);
        if (code != 0 && !s->wr_err) s->wr_err = sftp_status_err(code);
        return 0;
    }
    {
        group_t *g = &s->g[sl->g];
        int k = sl->k;
        size_t off = 0;
        int j;
        sl->kind = SL_FREE;
        for (j = 0; j < k; j++) off += g->plen[j];
        if (type == SFTP_DATA) {
            const uint8_t *d;
            size_t dl;
            if (sftp_data_parse(b, bl, &d, &dl) != 0 || dl > g->plen[k]) return dead(s, XE_IO);
            memcpy(g->buf + off, d, dl);
            g->pres[k] = (long long)dl;
        } else if (type == SFTP_STATUS) {
            uint32_t code;
            if (sftp_status_parse(b, bl, &code) != 0 || code == 0) return dead(s, XE_IO);
            g->pres[k] = code == SFTP_FX_EOF ? 0 : sftp_status_err(code);
        } else {
            return dead(s, XE_IO);
        }
        if (++g->nd == g->np) group_finish(s, sl->g);
        return 0;
    }
}

/* Take one message; when it is the reply to `want`, leave it for the caller (not consumed): 1.
 * Others are dispatched and consumed: 0. < 0: the connection failed. */
static int pump_one(sfs_t *s, uint32_t want, int have_want, uint8_t *type, const uint8_t **b, size_t *bl) {
    uint32_t id;
    int rc;
    if ((rc = msg_next(s, type, &id, b, bl)) != 0) return rc;
    if (have_want && id == want && *type != SFTP_VERSION) return 1;
    rc = dispatch(s, *type, id, *b, *bl);
    if (rc == 0) rc = msg_done(s);
    return rc;
}

/* Send a built request and wait for its reply (left unconsumed: call msg_done). */
static int call(sfs_t *s, sshw_t *w, uint32_t id, uint8_t *type, const uint8_t **b, size_t *bl) {
    int rc;
    if (s->dead) return XE_DISCONNECTED;
    if ((rc = req_send(s, w, 0)) != 0) return rc;
    for (;;) {
        rc = pump_one(s, id, 1, type, b, bl);
        if (rc == 1) return 0;
        if (rc < 0) return rc;
    }
}

/* A request answered by a STATUS: its error (0 = OK). */
static int call_status(sfs_t *s, sshw_t *w, uint32_t id) {
    uint8_t t;
    const uint8_t *b;
    size_t bl;
    uint32_t code;
    int rc = call(s, w, id, &t, &b, &bl);
    if (rc != 0) return rc;
    if (t != SFTP_STATUS || sftp_status_parse(b, bl, &code) != 0) rc = dead(s, XE_IO);
    else rc = sftp_status_err(code);
    msg_done(s);
    return rc;
}

static int full_path(sfs_t *s, const char *rel, char *out, size_t cap) {
    int n;
    if (!rel[0]) n = snprintf(out, cap, "%s", s->root);
    else if (strcmp(s->root, "/") == 0) n = snprintf(out, cap, "/%s", rel);
    else n = snprintf(out, cap, "%s/%s", s->root, rel);
    return n < 0 || (size_t)n >= cap ? XE_BAD_NAME : 0;
}

static int path_req(sfs_t *s, uint8_t type, const char *rel, sshw_t *w, uint32_t *id) {
    char p[SMBP_PATH_MAX];
    int rc = full_path(s, rel, p, sizeof p);
    if (rc != 0) return rc;
    req_begin(s, w, type, id);
    sshw_cstr(w, p);
    return 0;
}

/* ---- ops ---- */

static xkind_t kind_of(int k) { return k == SFTP_K_DIR ? XK_DIR : k == SFTP_K_FILE ? XK_FILE : XK_OTHER; }

static void fill_st(const sftp_attrs_t *a, xstat_t *st) {
    st->kind = kind_of(sftp_attrs_kind(a));
    st->size = (a->flags & SFTP_ATTR_SIZE) ? a->size : 0;
    st->mtime = (a->flags & SFTP_ATTR_ACMODTIME) ? a->mtime : 0;
}

static int stat_full(sfs_t *s, const char *full, xstat_t *st) {
    sshw_t w;
    uint32_t id;
    uint8_t t;
    const uint8_t *b;
    size_t bl;
    int rc;
    req_begin(s, &w, SFTP_STAT, &id);
    sshw_cstr(&w, full);
    if ((rc = call(s, &w, id, &t, &b, &bl)) != 0) return rc;
    if (t == SFTP_ATTRS) {
        sshr_t r;
        sftp_attrs_t a;
        sshr_init(&r, b, bl);
        if (sftp_attrs_parse(&r, &a) != 0) rc = dead(s, XE_IO);
        else fill_st(&a, st);
    } else if (t == SFTP_STATUS) {
        uint32_t code;
        rc = sftp_status_parse(b, bl, &code) != 0 || code == 0 ? dead(s, XE_IO) : sftp_status_err(code);
    } else {
        rc = dead(s, XE_IO);
    }
    msg_done(s);
    return rc;
}

static int f_stat(xfs_t *fs, const char *path, xstat_t *st) {
    sfs_t *s = SFS(fs);
    char p[SMBP_PATH_MAX];
    int rc = full_path(s, path, p, sizeof p);
    if (rc != 0) return rc;
    if (s->dead) return XE_DISCONNECTED;
    return stat_full(s, p, st);
}

static int get_handle(sfs_t *s, sshw_t *w, uint32_t id, sfh_t *fh) {
    uint8_t t;
    const uint8_t *b, *h;
    size_t bl, hl;
    int rc = call(s, w, id, &t, &b, &bl);
    if (rc != 0) return rc;
    if (t == SFTP_HANDLE) {
        if (sftp_handle_parse(b, bl, &h, &hl) != 0) rc = dead(s, XE_IO);
        else {
            memcpy(fh->h, h, hl);
            fh->hl = hl;
        }
    } else if (t == SFTP_STATUS) {
        uint32_t code;
        rc = sftp_status_parse(b, bl, &code) != 0 || code == 0 ? dead(s, XE_IO) : sftp_status_err(code);
    } else {
        rc = dead(s, XE_IO);
    }
    msg_done(s);
    return rc;
}

static int f_opendir(xfs_t *fs, const char *path, void **out) {
    sfs_t *s = SFS(fs);
    sdir_t *d;
    sshw_t w;
    uint32_t id;
    int rc;
    if (s->dead) return XE_DISCONNECTED;
    d = calloc(1, sizeof *d);
    if (!d) return XE_NOMEM;
    if ((rc = full_path(s, path, d->path, sizeof d->path)) != 0 || (rc = path_req(s, SFTP_OPENDIR, path, &w, &id)) != 0 ||
        (rc = get_handle(s, &w, id, &d->fh)) != 0) {
        if ((rc == XE_IO || rc == XE_NOT_FOUND) && !s->dead) { /* OpenSSH answers ENOTDIR either way */
            xstat_t st;
            if (stat_full(s, d->path, &st) == 0 && st.kind != XK_DIR) rc = XE_NOT_DIR;
        }
        free(d);
        return rc;
    }
    *out = d;
    return 0;
}

static int next_batch(sfs_t *s, sdir_t *d) {
    sshw_t w;
    uint32_t id, code;
    uint8_t t;
    const uint8_t *b;
    size_t bl;
    int rc;
    req_begin(s, &w, SFTP_READDIR, &id);
    sshw_str(&w, d->fh.h, d->fh.hl);
    if ((rc = call(s, &w, id, &t, &b, &bl)) != 0) return rc;
    free(d->body);
    d->body = NULL;
    if (t == SFTP_NAME) {
        d->body = malloc(bl ? bl : 1);
        if (!d->body) rc = XE_NOMEM;
        else {
            memcpy(d->body, b, bl);
            d->blen = bl;
            if (sftp_name_begin(&d->r, d->body, bl, &d->left) != 0) rc = dead(s, XE_IO);
        }
    } else if (t == SFTP_STATUS && sftp_status_parse(b, bl, &code) == 0 && code != 0) {
        if (code == SFTP_FX_EOF) d->eof = 1;
        else rc = sftp_status_err(code);
    } else {
        rc = dead(s, XE_IO);
    }
    msg_done(s);
    return rc;
}

static int f_readdir(xfs_t *fs, void *dir, char *name, size_t cap, xstat_t *st) {
    sfs_t *s = SFS(fs);
    sdir_t *d = dir;
    int rc;
    for (;;) {
        const uint8_t *nm;
        size_t nl;
        sftp_attrs_t a;
        int k;
        if (s->dead) return XE_DISCONNECTED;
        if (!d->body || d->left == 0) {
            if (d->eof) return 0;
            if ((rc = next_batch(s, d)) != 0) return rc;
            continue;
        }
        d->left--;
        if (sftp_name_next(&d->r, &nm, &nl, &a) != 0) return dead(s, XE_IO);
        if ((nl == 1 && nm[0] == '.') || (nl == 2 && nm[0] == '.' && nm[1] == '.')) continue;
        if (nl == 0 || nl >= cap || memchr(nm, 0, nl)) return XE_BAD_NAME;
        memcpy(name, nm, nl);
        name[nl] = '\0';
        if (!smbp_name_readable(name)) return XE_BAD_NAME;
        k = sftp_attrs_kind(&a);
        fill_st(&a, st);
        if (k == SFTP_K_LINK) {
            /* follow it: a link to a folder lists as a folder (a broken one stays "other") */
            char full[SMBP_PATH_MAX];
            xstat_t t;
            if (smbp_join(d->path, name, full, sizeof full) == 0 && stat_full(s, full, &t) == 0) *st = t;
            else if (s->dead) return XE_DISCONNECTED;
            else st->kind = XK_OTHER;
        }
        return 1;
    }
}

static int close_handle(sfs_t *s, const sfh_t *fh) {
    sshw_t w;
    uint32_t id;
    req_begin(s, &w, SFTP_CLOSE, &id);
    sshw_str(&w, fh->h, fh->hl);
    return call_status(s, &w, id);
}

static void f_closedir(xfs_t *fs, void *dir) {
    sfs_t *s = SFS(fs);
    sdir_t *d = dir;
    if (!d) return;
    if (!s->dead) (void)close_handle(s, &d->fh);
    free(d->body);
    free(d);
}

static int f_mkdir(xfs_t *fs, const char *path) {
    sfs_t *s = SFS(fs);
    sshw_t w;
    uint32_t id;
    int rc;
    if (s->dead) return XE_DISCONNECTED;
    if ((rc = path_req(s, SFTP_MKDIR, path, &w, &id)) != 0) return rc;
    sshw_u32(&w, 0); /* no attributes: the server's default mode */
    rc = call_status(s, &w, id);
    if (rc == XE_IO && !s->dead) { /* OpenSSH says only "Failure" for EEXIST */
        xstat_t st;
        if (f_stat(fs, path, &st) == 0) rc = XE_EXISTS;
    }
    return rc;
}

static int open_flags(xfs_t *fs, const char *path, uint32_t flags, void **out) {
    sfs_t *s = SFS(fs);
    sfh_t *fh;
    sshw_t w;
    uint32_t id;
    int rc;
    if (s->dead) return XE_DISCONNECTED;
    fh = calloc(1, sizeof *fh);
    if (!fh) return XE_NOMEM;
    if ((rc = path_req(s, SFTP_OPEN, path, &w, &id)) == 0) {
        sshw_u32(&w, flags);
        sshw_u32(&w, 0); /* attributes */
        rc = get_handle(s, &w, id, fh);
    }
    if (rc != 0) {
        free(fh);
        return rc;
    }
    *out = fh;
    return 0;
}

static int f_open_read(xfs_t *fs, const char *path, void **fh) { return open_flags(fs, path, SFTP_FXF_READ, fh); }

static int f_open_write(xfs_t *fs, const char *path, int resume, void **fh) {
    return open_flags(fs, path, SFTP_FXF_WRITE | SFTP_FXF_CREAT | (resume ? 0 : SFTP_FXF_TRUNC), fh);
}

static int slot_take(sfs_t *s, uint32_t id, uint8_t kind, int g, int k) {
    slot_t *sl = &s->ring[id & (RING - 1)];
    if (sl->kind != SL_FREE) return -1;
    sl->id = id;
    sl->kind = kind;
    sl->g = (int8_t)g;
    sl->k = (uint8_t)k;
    s->inflight++;
    return 0;
}

static int free_group(sfs_t *s) {
    int i;
    for (i = 0; i < GROUPS_MAX; i++)
        if (!s->g[i].used) return i;
    return -1;
}

/* Queue the READs of one group: up to GP_MAX pieces of rsize covering at most len bytes. */
static int group_start(sfs_t *s, const sfh_t *fh, xread_t *r, uint8_t *buf, size_t len, uint64_t off, int *gout) {
    int gi = free_group(s), k, np;
    group_t *g;
    size_t left = len;
    if (gi < 0) return 1;
    np = (int)((len + s->rsize - 1) / s->rsize);
    if (np > GP_MAX) np = GP_MAX;
    if (s->inflight + (unsigned)np + 4 > RING / 2) return 1;
    g = &s->g[gi];
    memset(g, 0, sizeof *g);
    g->used = 1;
    g->r = r;
    g->buf = buf;
    g->np = np;
    for (k = 0; k < np; k++) {
        sshw_t w;
        uint32_t id, pl = left < s->rsize ? (uint32_t)left : s->rsize;
        int rc;
        g->plen[k] = pl;
        left -= pl;
        req_begin(s, &w, SFTP_READ, &id);
        sshw_str(&w, fh->h, fh->hl);
        sshw_u64(&w, off);
        sshw_u32(&w, pl);
        if (slot_take(s, id, SL_READ, gi, k) != 0) return dead(s, XE_IO);
        if ((rc = req_send(s, &w, 0)) != 0) return rc;
        off += pl;
    }
    g->len = len - left;
    *gout = gi;
    return 0;
}

/* Every group fails (the connection is gone): window reads are told, none is touched again. */
static void give_up(sfs_t *s, int e) {
    int i;
    for (i = 0; i < GROUPS_MAX; i++) {
        group_t *g = &s->g[i];
        if (!g->used || g->done) continue;
        g->got = e;
        g->done = 1;
        if (g->r) {
            g->r->got = e;
            g->r->done = 1;
            g->used = 0;
        }
        s->completed++;
    }
    memset(s->ring, 0, sizeof s->ring);
    s->inflight = 0;
}

static long long f_pread(xfs_t *fs, void *fh, void *buf, size_t n, uint64_t off) {
    sfs_t *s = SFS(fs);
    int gi = -1, rc;
    long long got;
    if (s->dead) return XE_DISCONNECTED;
    if (n == 0) return 0;
    rc = group_start(s, fh, NULL, buf, n, off, &gi);
    if (rc == 1) return XE_BUSY;
    if (rc != 0) {
        give_up(s, rc);
        return rc;
    }
    while (!s->g[gi].done) {
        uint8_t t;
        const uint8_t *b;
        size_t bl;
        if ((rc = pump_one(s, 0, 0, &t, &b, &bl)) < 0) {
            give_up(s, rc);
            s->g[gi].used = 0;
            return rc;
        }
    }
    got = s->g[gi].got;
    s->g[gi].used = 0;
    return got;
}

static long long f_pwrite(xfs_t *fs, void *fhp, const void *buf, size_t n, uint64_t off) {
    sfs_t *s = SFS(fs);
    sfh_t *fh = fhp;
    const uint8_t *p = buf;
    size_t left = n;
    int rc = 0;
    if (s->dead) return XE_DISCONNECTED;
    s->wr_left = 0;
    s->wr_err = 0;
    while ((left > 0 || s->wr_left > 0) && rc == 0) {
        if (left > 0 && s->wr_left < WR_INFLIGHT && !s->wr_err) {
            sshw_t w;
            uint32_t id, pl = left < s->wsize ? (uint32_t)left : s->wsize;
            req_begin(s, &w, SFTP_WRITE, &id);
            sshw_str(&w, fh->h, fh->hl);
            sshw_u64(&w, off);
            sshw_u32(&w, pl);
            if (slot_take(s, id, SL_WRITE, 0, 0) != 0) {
                rc = dead(s, XE_IO);
                break;
            }
            s->wr_left++;
            if ((rc = req_send(s, &w, pl)) != 0 || (rc = dead(s, ssh_chan_write(s->ssh, p, pl))) != 0) break;
            p += pl;
            off += pl;
            left -= pl;
        } else {
            uint8_t t;
            const uint8_t *b;
            size_t bl;
            rc = pump_one(s, 0, 0, &t, &b, &bl);
            if (left > 0 && s->wr_err) left = 0; /* stop sending; collect what is out */
        }
    }
    if (rc < 0) {
        give_up(s, rc);
        return rc;
    }
    if (s->wr_err) return s->wr_err;
    return (long long)n;
}

static int f_close(xfs_t *fs, void *fhp) {
    sfs_t *s = SFS(fs);
    int rc = s->dead ? XE_DISCONNECTED : close_handle(s, fhp);
    free(fhp);
    return rc;
}

static void f_close_read(xfs_t *fs, void *fhp) {
    sfs_t *s = SFS(fs);
    sfh_t *fh = fhp;
    if (fh && !s->dead) {
        sshw_t w;
        uint32_t id;
        req_begin(s, &w, SFTP_CLOSE, &id);
        sshw_str(&w, fh->h, fh->hl);
        if (slot_take(s, id, SL_FORGET, 0, 0) == 0) (void)req_send(s, &w, 0);
    }
    free(fh);
}

static int f_rename(xfs_t *fs, const char *from, const char *to, int replace) {
    sfs_t *s = SFS(fs);
    char pf[SMBP_PATH_MAX], pt[SMBP_PATH_MAX];
    sshw_t w;
    uint32_t id;
    int rc;
    if (s->dead) return XE_DISCONNECTED;
    if ((rc = full_path(s, from, pf, sizeof pf)) != 0 || (rc = full_path(s, to, pt, sizeof pt)) != 0) return rc;
    if (replace && s->ver.posix_rename) {
        req_begin(s, &w, SFTP_EXTENDED, &id);
        sshw_cstr(&w, "posix-rename@openssh.com");
    } else {
        if (replace) {
            xstat_t st;
            if (stat_full(s, pt, &st) == 0 && st.kind == XK_FILE) {
                req_begin(s, &w, SFTP_REMOVE, &id);
                sshw_cstr(&w, pt);
                if ((rc = call_status(s, &w, id)) != 0 && rc != XE_NOT_FOUND) return rc;
            }
        }
        req_begin(s, &w, SFTP_RENAME, &id);
    }
    sshw_cstr(&w, pf);
    sshw_cstr(&w, pt);
    rc = call_status(s, &w, id);
    if (rc == XE_IO && !replace && !s->dead) { /* OpenSSH: "Failure" when the target exists */
        xstat_t st;
        if (stat_full(s, pt, &st) == 0) rc = XE_EXISTS;
    }
    return rc;
}

static int simple_path(xfs_t *fs, uint8_t type, const char *path) {
    sfs_t *s = SFS(fs);
    sshw_t w;
    uint32_t id;
    int rc;
    if (s->dead) return XE_DISCONNECTED;
    if ((rc = path_req(s, type, path, &w, &id)) != 0) return rc;
    return call_status(s, &w, id);
}

static int f_unlink(xfs_t *fs, const char *path) { return simple_path(fs, SFTP_REMOVE, path); }

static int f_rmdir(xfs_t *fs, const char *path) {
    int rc = simple_path(fs, SFTP_RMDIR, path);
    if (rc == XE_IO && !SFS(fs)->dead) {
        xstat_t st;
        if (f_stat(fs, path, &st) == 0) rc = st.kind == XK_DIR ? XE_EXISTS : XE_NOT_DIR; /* not empty */
    }
    return rc;
}

static int f_free_space(xfs_t *fs, const char *path, uint64_t *out) {
    sfs_t *s = SFS(fs);
    char p[SMBP_PATH_MAX];
    sshw_t w;
    uint32_t id;
    uint8_t t;
    const uint8_t *b;
    size_t bl;
    int rc;
    if (!s->ver.statvfs) return XE_NOT_SUPPORTED;
    if (s->dead) return XE_DISCONNECTED;
    if ((rc = full_path(s, path, p, sizeof p)) != 0) return rc;
    req_begin(s, &w, SFTP_EXTENDED, &id);
    sshw_cstr(&w, "statvfs@openssh.com");
    sshw_cstr(&w, p);
    if ((rc = call(s, &w, id, &t, &b, &bl)) != 0) return rc;
    rc = t == SFTP_EXTENDED_REPLY && sftp_statvfs_parse(b, bl, out) == 0 ? 0 : XE_NOT_SUPPORTED;
    msg_done(s);
    return rc;
}

static int session(sfs_t *s, char fp[SSH_FP_LEN], char *detail, size_t cap);

static int f_reconnect(xfs_t *fs) {
    sfs_t *s = SFS(fs);
    char fp[SSH_FP_LEN];
    give_up(s, XE_DISCONNECTED);
    ssh_close(s->ssh);
    s->ssh = NULL;
    return session(s, fp, NULL, 0);
}

static size_t f_chunk(xfs_t *fs) {
    sfs_t *s = SFS(fs);
    size_t a = (size_t)s->rsize * GP_MAX, b = (size_t)s->wsize * GP_MAX, c = a < b ? a : b;
    return c > 2u * 1024u * 1024u ? 2u * 1024u * 1024u : c;
}

static size_t f_read_window(xfs_t *fs) {
    sfs_t *s = SFS(fs);
    size_t bs = (size_t)s->rsize * GP_MAX;
    return bs > WIN_BLOCK ? WIN_BLOCK : bs;
}

static int f_read_start(xfs_t *fs, void *fh, xread_t *r) {
    sfs_t *s = SFS(fs);
    int gi, rc;
    if (s->dead) return XE_DISCONNECTED;
    if (!r->len) return XE_IO;
    rc = group_start(s, fh, r, r->buf, r->len, r->off, &gi);
    if (rc == 1) return s->inflight ? 1 : XE_IO;
    if (rc != 0) {
        give_up(s, rc);
        return rc;
    }
    return 0;
}

static int f_read_wait(xfs_t *fs) {
    sfs_t *s = SFS(fs);
    unsigned seen = s->completed;
    while (s->inflight > 0 && s->completed == seen) {
        uint8_t t;
        const uint8_t *b;
        size_t bl;
        int rc = pump_one(s, 0, 0, &t, &b, &bl);
        if (rc < 0) {
            give_up(s, rc);
            return rc;
        }
    }
    return 0;
}

static const xfs_ops_t k_sftp_ops = {
    f_stat, f_opendir, f_readdir, f_closedir, f_mkdir, f_open_read, f_open_write, f_pread, f_pwrite, f_close,
    f_rename, f_unlink, f_rmdir, f_free_space, f_reconnect, f_chunk, f_read_window, f_read_start, f_read_wait,
    f_close_read,
};

/* ---- connect ---- */

static int extended(sfs_t *s, const char *name, uint8_t *t, const uint8_t **b, size_t *bl) {
    sshw_t w;
    uint32_t id;
    req_begin(s, &w, SFTP_EXTENDED, &id);
    sshw_cstr(&w, name);
    return call(s, &w, id, t, b, bl);
}

static int sftp_start(sfs_t *s, char *detail, size_t cap);

static int session(sfs_t *s, char fp[SSH_FP_LEN], char *detail, size_t cap) {
    ssh_opts_t o;
    int rc;
    memset(&o, 0, sizeof o);
    o.host = s->conn.host;
    o.port = s->conn.port ? s->conn.port : 22;
    o.user = s->conn.user;
    o.password = s->conn.password;
    o.key = s->have_key ? &s->key : NULL;
    o.host_key = s->conn.host_key;
    o.timeout_s = s->conn.timeout_s;
    o.cancel = s->conn.cancel;
    s->dead = 0;
    s->pending = 0;
    s->inflight = 0;
    memset(s->ring, 0, sizeof s->ring);
    memset(s->g, 0, sizeof s->g);
    if ((rc = ssh_open(&s->ssh, &o, fp, detail, cap)) != 0) return rc;
    if ((rc = sftp_start(s, detail, cap)) != 0) {
        ssh_close(s->ssh);
        s->ssh = NULL;
    }
    return rc;
}

/* INIT / VERSION, the server's limits, and the root folder. */
static int sftp_start(sfs_t *s, char *detail, size_t cap) {
    sshw_t w;
    uint8_t t;
    uint32_t id;
    const uint8_t *b;
    size_t bl;
    int rc;
    /* INIT / VERSION */
    sshw_init(&w, s->req, sizeof s->req);
    sshw_u32(&w, 5);
    sshw_u8(&w, SFTP_INIT);
    sshw_u32(&w, 3);
    if ((rc = dead(s, ssh_chan_write(s->ssh, s->req, w.len))) != 0) goto bad;
    if ((rc = msg_next(s, &t, &id, &b, &bl)) != 0) goto bad;
    if (t != SFTP_VERSION || sftp_version_parse(b, bl, &s->ver) != 0 || s->ver.version < 3) {
        rc = XE_NOT_SUPPORTED;
        if (detail && cap) snprintf(detail, cap, "%s", "the server's SFTP is not version 3");
        goto bad;
    }
    msg_done(s);
    s->rsize = s->wsize = PIECE_DEFAULT;
    if (s->ver.limits && extended(s, "limits@openssh.com", &t, &b, &bl) == 0) {
        uint64_t mr, mw;
        if (t == SFTP_EXTENDED_REPLY && sftp_limits_parse(b, bl, &mr, &mw) == 0) {
            if (mr >= 4096) s->rsize = mr > PIECE_MAX ? PIECE_MAX : (uint32_t)mr;
            if (mw >= 4096) s->wsize = mw > PIECE_MAX ? PIECE_MAX : (uint32_t)mw;
        }
        msg_done(s);
    }
    if (s->dead) {
        rc = XE_DISCONNECTED;
        goto bad;
    }
    /* the root */
    if (s->conn.from_root && !s->conn.base[0]) {
        snprintf(s->root, sizeof s->root, "/");
    } else if (s->conn.base[0] == '/') {
        snprintf(s->root, sizeof s->root, "%s", s->conn.base);
    } else {
        sshr_t r;
        uint32_t cnt;
        const uint8_t *nm;
        size_t nl;
        sftp_attrs_t a;
        req_begin(s, &w, SFTP_REALPATH, &id);
        sshw_cstr(&w, ".");
        if ((rc = call(s, &w, id, &t, &b, &bl)) != 0) goto bad;
        if (t != SFTP_NAME || sftp_name_begin(&r, b, bl, &cnt) != 0 || cnt < 1 || sftp_name_next(&r, &nm, &nl, &a) != 0 ||
            nl == 0 || nl >= sizeof s->root || nm[0] != '/') {
            msg_done(s);
            rc = XE_IO;
            goto bad;
        }
        memcpy(s->root, nm, nl);
        s->root[nl] = '\0';
        msg_done(s);
        if (s->conn.base[0]) {
            char j[SMBP_PATH_MAX];
            if (smbp_join(strcmp(s->root, "/") == 0 ? "" : s->root, s->conn.base, j, sizeof j) != 0) {
                rc = XE_BAD_NAME;
                goto bad;
            }
            snprintf(s->root, sizeof s->root, "%s%s", j[0] == '/' ? "" : "/", j);
        }
    }
    /* "/a/b/" -> "/a/b" */
    {
        size_t l = strlen(s->root);
        while (l > 1 && s->root[l - 1] == '/') s->root[--l] = '\0';
    }
    return 0;
bad:
    return rc;
}

#ifdef SSH_FUZZ
/* Fuzzing: the SFTP layer over a session the fuzzer plays the server of (ssh_fuzz_session). */
int sftpfs_fuzz_open(xfs_t *fs, ssh_t *ssh) {
    sfs_t *s = calloc(1, sizeof *s);
    int rc;
    if (!s) {
        ssh_close(ssh);
        return XE_NOMEM;
    }
    s->ssh = ssh;
    s->next_id = 1;
    s->conn.timeout_s = 1;
    if ((rc = sftp_start(s, NULL, 0)) != 0) {
        ssh_close(ssh);
        free(s);
        return rc;
    }
    fs->ops = &k_sftp_ops;
    fs->impl = s;
    return 0;
}
#endif

int sftpfs_open(xfs_t *fs, const sftp_conn_t *c, char fp[SSH_FP_LEN], char *detail, size_t cap) {
    sfs_t *s = calloc(1, sizeof *s);
    int rc;
    if (fp) fp[0] = '\0';
    if (detail && cap) detail[0] = '\0';
    if (!s) return XE_NOMEM;
    s->conn = *c;
    s->conn.key_pem = NULL;
    s->next_id = 1;
    if (c->key_pem && c->key_len) {
        const char *why = NULL;
        if (ssh_userkey_parse(c->key_pem, c->key_len, &s->key, &why) != 0) {
            if (detail && cap) snprintf(detail, cap, "%s", why ? why : "key_format");
            sftp_conn_clear(&s->conn);
            free(s);
            return XE_AUTH;
        }
        s->have_key = 1;
    }
    rc = session(s, fp, detail, cap);
    if (rc != 0) {
        if (s->have_key) ssh_userkey_free(&s->key);
        sftp_conn_clear(&s->conn);
        ssh_wipe(s, sizeof *s);
        free(s);
        return rc;
    }
    fs->ops = &k_sftp_ops;
    fs->impl = s;
    return 0;
}

void sftpfs_close(xfs_t *fs) {
    sfs_t *s = fs->impl ? SFS(fs) : NULL;
    if (!s) return;
    ssh_close(s->ssh);
    if (s->have_key) ssh_userkey_free(&s->key);
    sftp_conn_clear(&s->conn);
    ssh_wipe(s, sizeof *s);
    free(s);
    fs->impl = NULL;
}

int sftpfs_owns(const xfs_t *fs) { return fs->ops == &k_sftp_ops; }

const char *sftpfs_info(xfs_t *fs) {
    sfs_t *s = fs->impl ? SFS(fs) : NULL;
    return s && s->ssh ? ssh_info(s->ssh) : "SFTP";
}
