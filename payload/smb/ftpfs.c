/* See ftpfs.h. Threads: every op may run on any thread; the session pool is under fs->mu, and a
 * session is used by one thread at a time (taken / given back). Nothing logs a password. */
#include "ftpfs.h"

#include <errno.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include "ftp_parse.h"
#include "nio.h"
#include "smbd_log.h"

#define LINE_MAX_B 8192u            /* one reply line */
#define REPLY_MAX_B (64u * 1024u)   /* one (multi-line) reply */
#define LIST_MAX_B (48u * 1024u * 1024u) /* one listing's text */
#define LIST_ENTRIES_CAP 100000u
#define LINKS_SIZED_MAX 64          /* links of one folder whose real size is asked for */
#define RECLAIM_MS 5000             /* a parked transfer's end reply, and the NOOP after it */
#define COMMIT_MS (5 * 60 * 1000)   /* a server confirming an upload once all of it was sent */
#define FTP_CHUNK (4u * 1024u * 1024u)

typedef enum { X_NONE = 0, X_RETR, X_STOR } xfer_t;

typedef struct ftp_sess {
    nio_t *ctl;
    nio_t *data;
    xfer_t xfer;
    const void *owner; /* the handle a parked RETR belongs to (NULL once that handle closed) */
    uint64_t at;       /* where a RETR's stream is */
    int busy;
    unsigned gen;
    unsigned long used; /* last use, for taking back the oldest parked transfer */
    char *buf;          /* control line buffer (LINE_MAX_B) */
    size_t pos, end;
    char last[256];     /* the last reply's last line (for a detail; never holds a password) */
} ftp_sess_t;

typedef struct {
    rconn_t c;
    pthread_mutex_t mu;
    pthread_cond_t cv;
    ftp_sess_t *s[FTP_SESS_MAX];
    int n;          /* sessions in s[] (a slot being signed in counts) */
    int limit;      /* most sessions the server allows us */
    unsigned gen;   /* reconnect generation */
    unsigned long tick;
    unsigned feat;
    int feat_known;
    int no_epsv;
    int tls;        /* FTPS */
    int implicit;
    int step_ms;
    char home[SMBP_PATH_MAX];
} ftp_t;

typedef struct {
    int write;
    char path[SMBP_PATH_MAX]; /* on the server */
    /* read: a RETR of this handle reached the file's end at `end_at`. A read there (a copy's last
     * read, which finds the end) answers 0 without asking the server to restart at the end: a
     * server with no REST refused that, and a whole file read in one go failed at its end. */
    int ended;
    uint64_t end_at;
    /* write */
    ftp_sess_t *ws;
    uint64_t wpos;
    int resume;
} ftp_fh_t;

typedef struct {
    char **names;
    xstat_t *st;
    size_t n, at;
} ftp_dir_t;

static const xfs_ops_t FTP_OPS;

int ftpfs_owns(const xfs_t *fs) { return fs->ops == &FTP_OPS; }

/* ---- the control connection ---- */

static int ctl_line(ftp_t *f, ftp_sess_t *s, char *out, size_t cap, size_t *len) {
    size_t n = 0;
    (void)f;
    for (;;) {
        if (s->pos >= s->end) {
            long k = nio_read(s->ctl, s->buf, LINE_MAX_B);
            if (k == 0) return XE_DISCONNECTED;
            if (k < 0) return (int)k;
            s->pos = 0;
            s->end = (size_t)k;
        }
        {
            char ch = s->buf[s->pos++];
            if (ch == '\n') {
                if (n && out[n - 1] == '\r') n--;
                out[n] = '\0';
                *len = n;
                return 0;
            }
            if (n + 1 >= cap) return XE_IO; /* a line longer than any reply should be */
            out[n++] = ch;
        }
    }
}

/* One reply: its code; `each` (may be NULL) sees every line. */
static int ctl_reply(ftp_t *f, ftp_sess_t *s, int *code, void (*each)(void *, const char *), void *arg) {
    char *line = malloc(LINE_MAX_B);
    size_t len, total = 0;
    int first = 0, rc;
    if (!line) return XE_NOMEM;
    for (;;) {
        int c, last;
        if ((rc = ctl_line(f, s, line, LINE_MAX_B, &len)) != 0) break;
        total += len + 2;
        if (total > REPLY_MAX_B) {
            rc = XE_IO;
            break;
        }
        if (each) each(arg, line);
        if (ftp_reply_line(line, &c, &last)) {
            if (!first) first = c;
            if (last && c == first) {
                *code = c;
                snprintf(s->last, sizeof s->last, "%s", line);
                break;
            }
        } else if (!first) {
            rc = XE_IO; /* not a reply */
            break;
        }
    }
    free(line);
    return rc;
}

static int ctl_send(ftp_sess_t *s, const char *fmt, ...) {
    char cmd[SMBP_PATH_MAX + 600];
    va_list ap;
    int k, rc;
    va_start(ap, fmt);
    k = vsnprintf(cmd, sizeof cmd - 2, fmt, ap);
    va_end(ap);
    if (k < 0 || (size_t)k >= sizeof cmd - 2) return XE_BAD_NAME;
    if (memchr(cmd, '\r', (size_t)k) || memchr(cmd, '\n', (size_t)k)) return XE_BAD_NAME; /* no command injection */
    memcpy(cmd + k, "\r\n", 3);
    rc = nio_write(s->ctl, cmd, (size_t)k + 2);
    if (rc == 0) rc = nio_flush(s->ctl);
    memset(cmd, 0, sizeof cmd); /* it may have been PASS */
    return rc;
}

static int ctl_cmd(ftp_t *f, ftp_sess_t *s, int *code, const char *fmt, ...) {
    char cmd[SMBP_PATH_MAX + 600];
    va_list ap;
    int k, rc;
    va_start(ap, fmt);
    k = vsnprintf(cmd, sizeof cmd, fmt, ap);
    va_end(ap);
    if (k < 0 || (size_t)k >= sizeof cmd) return XE_BAD_NAME;
    rc = ctl_send(s, "%s", cmd);
    memset(cmd, 0, sizeof cmd);
    if (rc != 0) return rc;
    return ctl_reply(f, s, code, NULL, NULL);
}

/* A reply code as an error (for a command that failed). */
static int code_err(int code) {
    switch (code) {
    case 421: return XE_DISCONNECTED;
    case 425:
    case 426: return XE_DISCONNECTED;
    case 450:
    case 550: return XE_NOT_FOUND;
    case 451: return XE_IO;
    case 452:
    case 552: return XE_NO_SPACE;
    case 530:
    case 532: return XE_AUTH;
    case 553: return XE_BAD_NAME;
    case 500:
    case 501:
    case 502:
    case 504: return XE_NOT_SUPPORTED;
    default: return XE_IO;
    }
}

static void sess_free(ftp_sess_t *s) {
    if (!s) return;
    nio_close(s->data);
    nio_close(s->ctl);
    free(s->buf);
    free(s);
}

static void feat_each(void *arg, const char *line) {
    unsigned *f = arg;
    if (line[0] == ' ') *f |= ftp_feat_line(line);
}

/* MLST's fact line: the one that starts with a space (2048 bytes kept). */
static void fact_each(void *arg, const char *line) {
    char *out = arg;
    if (line[0] == ' ' && !out[0]) snprintf(out, 2048, "%s", line + 1);
}

static int too_many(const char *last) {
    /* "421 Too many connections", "530 ... maximum number of ...", "421 There are too many ..." */
    const char *p;
    char low[256];
    size_t i;
    for (i = 0; last[i] && i + 1 < sizeof low; i++) low[i] = (char)(last[i] >= 'A' && last[i] <= 'Z' ? last[i] + 32 : last[i]);
    low[i] = '\0';
    p = low;
    return strstr(p, "too many") || strstr(p, "maximum") || strstr(p, "connection limit");
}

/* Sign in a new session: 0, XE_BUSY (the server has too many connections from us), or an error. */
static int sess_open(ftp_t *f, ftp_sess_t **out, char *detail, size_t dcap, rfs_cert_t *cert) {
    ftp_sess_t *s = calloc(1, sizeof *s);
    int rc, code = 0;
    *out = NULL;
    if (!s || !(s->buf = malloc(LINE_MAX_B))) {
        free(s);
        return XE_NOMEM;
    }
    rc = nio_connect(&s->ctl, f->c.host, f->c.port, f->step_ms, f->c.cancel);
    if (rc != 0) goto fail;
    if (f->implicit) {
        rc = nio_tls(s->ctl, f->c.host, f->c.host_key, NULL, cert);
        if (rc != 0) goto fail;
    }
    rc = ctl_reply(f, s, &code, NULL, NULL);
    if (rc != 0) goto fail;
    if (code != 220) {
        rc = code == 421 || too_many(s->last) ? XE_BUSY : XE_UNREACHABLE;
        if (detail) snprintf(detail, dcap, "%.150s", s->last);
        goto fail;
    }
    if (f->tls && !f->implicit) {
        if ((rc = ctl_cmd(f, s, &code, "AUTH TLS")) != 0) goto fail;
        if (code != 234) {
            rc = XE_NOT_SUPPORTED;
            if (detail) snprintf(detail, dcap, "the server does not offer FTPS (AUTH TLS): %.120s", s->last);
            goto fail;
        }
        /* Bytes already read past the 234 came in the clear: read after the handshake they would
         * pass for replies over TLS (anyone on the path could add "257 /their/folder"). A real
         * server sends nothing until the client's handshake. */
        if (s->pos != s->end) {
            rc = XE_TLS;
            if (detail) snprintf(detail, dcap, "the server sent more after agreeing to FTPS (AUTH TLS)");
            goto fail;
        }
        rc = nio_tls(s->ctl, f->c.host, f->c.host_key, NULL, cert);
        if (rc != 0) goto fail;
    }
    rc = ctl_cmd(f, s, &code, "USER %s", f->c.user[0] ? f->c.user : "anonymous");
    if (rc != 0) goto fail;
    if (code == 331 || code == 332) {
        rc = ctl_cmd(f, s, &code, "PASS %s", f->c.user[0] ? f->c.password : "anonymous@");
        if (rc != 0) goto fail;
    }
    if (code != 230 && code != 202) {
        rc = code == 421 || too_many(s->last) ? XE_BUSY : XE_AUTH;
        if (detail) snprintf(detail, dcap, "%.150s", s->last);
        goto fail;
    }
    if (f->tls) {
        if ((rc = ctl_cmd(f, s, &code, "PBSZ 0")) != 0) goto fail;
        if ((rc = ctl_cmd(f, s, &code, "PROT P")) != 0) goto fail;
        if (code != 200) {
            rc = XE_NOT_SUPPORTED;
            if (detail) snprintf(detail, dcap, "the server refuses encrypted data connections: %.120s", s->last);
            goto fail;
        }
    }
    if (!f->feat_known) {
        unsigned feat = 0;
        if ((rc = ctl_send(s, "FEAT")) != 0) goto fail;
        if ((rc = ctl_reply(f, s, &code, feat_each, &feat)) != 0) goto fail;
        pthread_mutex_lock(&f->mu);
        f->feat = code == 211 ? feat : 0;
        f->feat_known = 1;
        pthread_mutex_unlock(&f->mu);
    }
    if (f->feat & FTP_FEAT_UTF8) (void)ctl_cmd(f, s, &code, "OPTS UTF8 ON");
    if ((rc = ctl_cmd(f, s, &code, "TYPE I")) != 0) goto fail;
    if (code != 200) {
        rc = XE_NOT_SUPPORTED;
        if (detail) snprintf(detail, dcap, "the server refuses binary transfers: %.120s", s->last);
        goto fail;
    }
    if (!f->home[0]) {
        char home[SMBP_PATH_MAX] = "/";
        if (!f->c.from_root) {
            if ((rc = ctl_cmd(f, s, &code, "PWD")) != 0) goto fail;
            {
                /* the quoted path of the last line */
                const char *q = s->last;
                if (code != 257 || ftp_parse_pwd(q, home, sizeof home) != 0 || home[0] != '/') snprintf(home, sizeof home, "/");
            }
        }
        pthread_mutex_lock(&f->mu);
        if (!f->home[0]) snprintf(f->home, sizeof f->home, "%s", home);
        pthread_mutex_unlock(&f->mu);
    }
    *out = s;
    return 0;
fail:
    sess_free(s);
    return rc;
}

/* ---- the pool ---- */

/* Close a parked transfer and read its end reply, then a NOOP in step. 0 = the session is usable;
 * else it was dropped (caller frees). */
static int end_xfer(ftp_t *f, ftp_sess_t *s) {
    int code = 0, rc;
    if (s->xfer == X_NONE) return 0;
    nio_close(s->data);
    s->data = NULL;
    s->xfer = X_NONE;
    s->owner = NULL;
    nio_set_timeout(s->ctl, RECLAIM_MS);
    rc = ctl_reply(f, s, &code, NULL, NULL); /* 426 / 451 / 226: the transfer ended */
    if (rc == 0) {
        rc = ctl_cmd(f, s, &code, "NOOP");
        if (rc == 0 && code != 200) rc = XE_IO; /* out of step (a late second reply) */
    }
    nio_set_timeout(s->ctl, f->step_ms);
    return rc;
}

/* A session to use: `want` picks one whose RETR for `owner` stands at `at` (when it has none,
 * any idle one). Waits when every session is taken. *created is set when it is new. */
static int sess_take(ftp_t *f, const void *owner, uint64_t at, int want, ftp_sess_t **out) {
    int i, rc;
    *out = NULL;
    pthread_mutex_lock(&f->mu);
    for (;;) {
        ftp_sess_t *pick = NULL, *parked = NULL;
        if (f->c.cancel && *f->c.cancel) {
            pthread_mutex_unlock(&f->mu);
            return XE_CANCELLED;
        }
        for (i = 0; i < f->n; i++) {
            ftp_sess_t *s = f->s[i];
            if (!s || s->busy) continue;
            if (want && s->xfer == X_RETR && s->owner == owner && s->at == at) {
                pick = s;
                break;
            }
            if (s->xfer == X_NONE && !pick) pick = s;
            if (s->xfer == X_RETR && (!parked || s->used < parked->used)) parked = s;
        }
        if (pick && pick->xfer == X_RETR && !(want && pick->owner == owner && pick->at == at)) pick = NULL;
        if (pick) {
            pick->busy = 1;
            pick->used = ++f->tick;
            pthread_mutex_unlock(&f->mu);
            *out = pick;
            return 0;
        }
        if (f->n < f->limit) {
            ftp_sess_t *s = NULL;
            /* A NULL entry is a reservation. Its index is not kept across the unlock: a reconnect or
             * another taker may compact the array meanwhile, and writing back by the old index
             * overwrote a live session (or landed past n). Reservations are all alike, so the
             * first NULL is ours to fill or to give back. */
            f->s[f->n++] = NULL;
            pthread_mutex_unlock(&f->mu);
            rc = sess_open(f, &s, NULL, 0, NULL);
            pthread_mutex_lock(&f->mu);
            for (i = 0; i < f->n && f->s[i]; i++) {
            }
            if (rc == 0) {
                s->busy = 1;
                s->gen = f->gen;
                s->used = ++f->tick;
                if (i < f->n) f->s[i] = s;
                pthread_mutex_unlock(&f->mu);
                *out = s;
                return 0;
            }
            /* give the slot back (compact) */
            if (i < f->n) {
                for (; i + 1 < f->n; i++) f->s[i] = f->s[i + 1];
                f->n--;
            }
            if (rc == XE_BUSY && f->n > 0) {
                /* the server allows us no more than we have: never ask again */
                f->limit = f->n;
                smbd_log("ftp %s: the server allows %d connections from us", f->c.host, f->limit);
                continue;
            }
            pthread_mutex_unlock(&f->mu);
            return rc == XE_BUSY ? XE_UNREACHABLE : rc;
        }
        if (parked) {
            parked->busy = 1;
            parked->used = ++f->tick;
            pthread_mutex_unlock(&f->mu);
            if (end_xfer(f, parked) == 0) {
                *out = parked;
                return 0;
            }
            /* dropped: free it and look again */
            pthread_mutex_lock(&f->mu);
            for (i = 0; i < f->n; i++)
                if (f->s[i] == parked) {
                    for (; i + 1 < f->n; i++) f->s[i] = f->s[i + 1];
                    f->n--;
                    break;
                }
            pthread_cond_broadcast(&f->cv);
            pthread_mutex_unlock(&f->mu);
            sess_free(parked);
            pthread_mutex_lock(&f->mu);
            continue;
        }
        {
            struct timespec ts;
            clock_gettime(CLOCK_REALTIME, &ts);
            ts.tv_sec += 1;
            pthread_cond_timedwait(&f->cv, &f->mu, &ts);
        }
    }
}

/* Give a session back; `bad` (or a reconnect since it was taken) drops it. */
static void sess_give(ftp_t *f, ftp_sess_t *s, int bad) {
    int i, drop;
    pthread_mutex_lock(&f->mu);
    drop = bad || s->gen != f->gen;
    s->busy = 0;
    if (drop) {
        for (i = 0; i < f->n; i++)
            if (f->s[i] == s) {
                for (; i + 1 < f->n; i++) f->s[i] = f->s[i + 1];
                f->n--;
                break;
            }
    }
    pthread_cond_broadcast(&f->cv);
    pthread_mutex_unlock(&f->mu);
    if (drop) sess_free(s);
}

/* A transient failure: the connection, not the answer. */
static int bad_conn(int rc) { return rc == XE_DISCONNECTED || rc == XE_TIMEOUT || rc == XE_IO || rc == XE_TLS; }

/* A session ready for a command (no transfer parked on it). */
static int sess_cmd(ftp_t *f, ftp_sess_t **out) {
    ftp_sess_t *s;
    int rc = sess_take(f, NULL, 0, 0, &s);
    if (rc != 0) return rc;
    if (s->xfer != X_NONE && end_xfer(f, s) != 0) {
        sess_give(f, s, 1);
        return sess_take(f, NULL, 0, 0, out);
    }
    *out = s;
    return 0;
}

/* ---- data connections ---- */

/* Open a data connection and send `cmd`; on a preliminary 1xx the connection is ready (TLS done).
 * 0, or an error (the command's own refusal as code_err). */
static int data_open(ftp_t *f, ftp_sess_t *s, nio_t **out, const char *fmt, const char *arg) {
    char host[64] = "", peer[64];
    uint16_t port = 0;
    int code = 0, rc;
    nio_t *d = NULL;
    *out = NULL;
    if (nio_peer(s->ctl, peer, sizeof peer) != 0) return XE_IO;
    if (!f->no_epsv) {
        if ((rc = ctl_cmd(f, s, &code, "EPSV")) != 0) return rc;
        if (code == 229 && ftp_parse_epsv(s->last, &port) == 0) {
            snprintf(host, sizeof host, "%s", peer);
        } else {
            f->no_epsv = 1;
        }
    }
    if (!port) {
        if ((rc = ctl_cmd(f, s, &code, "PASV")) != 0) return rc;
        if (code != 227 || ftp_parse_pasv(s->last, host, sizeof host, &port) != 0) return XE_IO;
        /* A reply naming 0.0.0.0, or an address the server sees behind NAT: the data connection
         * goes where the control connection went. */
        snprintf(host, sizeof host, "%s", peer);
    }
    rc = nio_connect(&d, host, port, f->step_ms, f->c.cancel);
    if (rc != 0) return rc;
    rc = ctl_cmd(f, s, &code, fmt, arg);
    if (rc != 0) {
        nio_close(d);
        return rc;
    }
    if (code != 150 && code != 125) {
        nio_close(d);
        return code_err(code);
    }
    if (f->tls) {
        rc = nio_tls(d, f->c.host, f->c.host_key, s->ctl, NULL);
        if (rc != 0) {
            nio_close(d);
            return rc;
        }
    }
    *out = d;
    return 0;
}

/* ---- paths ---- */

static int srv_path(ftp_t *f, const char *rel, char *out, size_t cap) {
    return ftp_path_under(f->home, rel, out, cap) == 0 ? 0 : XE_BAD_NAME;
}

/* ---- ops ---- */

static int64_t now_s(void) { return (int64_t)time(NULL); }

static int f_stat_srv(ftp_t *f, ftp_sess_t *s, const char *p, xstat_t *st) {
    int code = 0, rc;
    memset(st, 0, sizeof *st);
    if (!strcmp(p, "/")) {
        st->kind = XK_DIR;
        return 0;
    }
    if (f->feat & FTP_FEAT_MLST) {
        char fact[2048] = "";
        ftp_entry_t e;
        rc = ctl_send(s, "MLST %s", p);
        if (rc != 0) return rc;
        rc = ctl_reply(f, s, &code, fact_each, fact);
        if (rc != 0) return rc;
        if (code == 250 && fact[0] && ftp_list_line(fact, strlen(fact), 1, 0, &e)) {
            st->kind = e.kind == FTP_E_DIR ? XK_DIR : e.kind == FTP_E_FILE ? XK_FILE : XK_OTHER;
            st->size = e.size;
            st->mtime = e.mtime > 0 ? (uint64_t)e.mtime : 0;
            if (st->kind != XK_OTHER) return 0;
        } else if (code == 550) {
            return XE_NOT_FOUND;
        } else if (code == 530) {
            return XE_AUTH;
        }
        /* a link, or an answer this cannot read: ask the plain way */
    }
    /* SIZE answers for a file; CWD finds a folder */
    if ((rc = ctl_cmd(f, s, &code, "SIZE %s", p)) != 0) return rc;
    if (code == 213) {
        const char *v = s->last + 4;
        uint64_t sz = 0;
        while (*v >= '0' && *v <= '9') sz = sz * 10 + (uint64_t)(*v++ - '0');
        st->kind = XK_FILE;
        st->size = sz;
        if (f->feat & FTP_FEAT_MDTM) {
            int64_t t;
            if (ctl_cmd(f, s, &code, "MDTM %s", p) == 0 && code == 213 && ftp_parse_time14(s->last + 4, strlen(s->last + 4), &t) == 0)
                st->mtime = (uint64_t)t;
        }
        return 0;
    }
    if ((rc = ctl_cmd(f, s, &code, "CWD %s", p)) != 0) return rc;
    if (code == 250) {
        st->kind = XK_DIR;
        return 0;
    }
    if (code == 421) return XE_DISCONNECTED;
    if (code == 530) return XE_AUTH;
    return XE_NOT_FOUND;
}

static int f_stat(xfs_t *fs, const char *path, xstat_t *st) {
    ftp_t *f = fs->impl;
    char p[SMBP_PATH_MAX];
    ftp_sess_t *s;
    int rc;
    if ((rc = srv_path(f, path, p, sizeof p)) != 0) return rc;
    if ((rc = sess_cmd(f, &s)) != 0) return rc;
    rc = f_stat_srv(f, s, p, st);
    sess_give(f, s, bad_conn(rc));
    return rc;
}

static void dir_free(ftp_dir_t *d) {
    size_t i;
    if (!d) return;
    for (i = 0; i < d->n; i++) free(d->names[i]);
    free(d->names);
    free(d->st);
    free(d);
}

static int f_opendir(xfs_t *fs, const char *path, void **dir) {
    ftp_t *f = fs->impl;
    char p[SMBP_PATH_MAX];
    ftp_sess_t *s;
    nio_t *d = NULL;
    char *text = NULL;
    size_t len = 0, cap = 0;
    ftp_dir_t *out = NULL;
    int rc, code = 0, mlsd = (f->feat & FTP_FEAT_MLST) != 0, links = 0;
    *dir = NULL;
    if ((rc = srv_path(f, path, p, sizeof p)) != 0) return rc;
    if ((rc = sess_cmd(f, &s)) != 0) return rc;
    if (!mlsd) {
        /* LIST of the folder itself: CWD there first, so no server reads the path as options */
        if ((rc = ctl_cmd(f, s, &code, "CWD %s", p)) != 0) goto done;
        if (code != 250) {
            rc = code == 550 ? XE_NOT_FOUND : code_err(code);
            /* a file is not a folder */
            if (rc == XE_NOT_FOUND) {
                int c2;
                if (ctl_cmd(f, s, &c2, "SIZE %s", p) == 0 && c2 == 213) rc = XE_NOT_DIR;
            }
            goto done;
        }
        rc = data_open(f, s, &d, "LIST%s", "");
    } else {
        rc = data_open(f, s, &d, "MLSD %s", p);
        if (rc == XE_NOT_FOUND) {
            int c2;
            if (ctl_cmd(f, s, &c2, "SIZE %s", p) == 0 && c2 == 213) rc = XE_NOT_DIR;
        }
    }
    if (rc != 0) goto done;
    for (;;) {
        long k;
        if (len + 65536 > cap) {
            size_t nc = cap ? cap * 2 : 262144;
            char *nt;
            if (nc > LIST_MAX_B + 65536) {
                rc = XE_IO; /* a listing bigger than any folder this is for */
                break;
            }
            nt = realloc(text, nc);
            if (!nt) {
                rc = XE_NOMEM;
                break;
            }
            text = nt;
            cap = nc;
        }
        k = nio_read(d, text + len, cap - len - 1);
        if (k == 0) break;
        if (k < 0) {
            rc = (int)k;
            break;
        }
        len += (size_t)k;
    }
    nio_close(d);
    d = NULL;
    if (rc != 0) goto done;
    if ((rc = ctl_reply(f, s, &code, NULL, NULL)) != 0) goto done;
    if (code != 226 && code != 250) {
        rc = code_err(code);
        goto done;
    }
    text[len] = '\0';
    out = calloc(1, sizeof *out);
    if (!out) {
        rc = XE_NOMEM;
        goto done;
    }
    {
        size_t at = 0, ecap = 0;
        int64_t now = now_s();
        while (at < len) {
            const char *line = text + at, *nl = memchr(line, '\n', len - at);
            size_t ll = nl ? (size_t)(nl - line) : len - at;
            ftp_entry_t e;
            at += ll + 1;
            if (!ftp_list_line(line, ll, mlsd, now, &e)) continue;
            if (out->n >= LIST_ENTRIES_CAP) break;
            if (out->n == ecap) {
                size_t nc = ecap ? ecap * 2 : 256;
                char **nn = realloc(out->names, nc * sizeof *nn);
                xstat_t *ns;
                if (!nn) {
                    rc = XE_NOMEM;
                    break;
                }
                out->names = nn;
                ns = realloc(out->st, nc * sizeof *ns);
                if (!ns) {
                    rc = XE_NOMEM;
                    break;
                }
                out->st = ns;
                ecap = nc;
            }
            out->names[out->n] = malloc(e.name_len + 1);
            if (!out->names[out->n]) {
                rc = XE_NOMEM;
                break;
            }
            memcpy(out->names[out->n], e.name, e.name_len);
            out->names[out->n][e.name_len] = '\0';
            out->st[out->n].kind = e.kind == FTP_E_DIR ? XK_DIR : e.kind == FTP_E_FILE ? XK_FILE : XK_OTHER;
            out->st[out->n].size = e.size;
            out->st[out->n].mtime = e.mtime > 0 ? (uint64_t)e.mtime : 0;
            out->n++;
        }
    }
    if (rc != 0) goto done;
    /* A link's listed size is the link's own: ask SIZE for a file behind it (a folder behind a link
     * stays a link: it is not walked into). */
    {
        size_t i;
        for (i = 0; i < out->n && links < LINKS_SIZED_MAX; i++) {
            char lp[SMBP_PATH_MAX];
            if (out->st[i].kind != XK_OTHER) continue;
            links++;
            if (snprintf(lp, sizeof lp, "%s%s%s", p, p[strlen(p) - 1] == '/' ? "" : "/", out->names[i]) >= (int)sizeof lp) continue;
            if (strpbrk(out->names[i], "\r\n")) continue;
            if (ctl_cmd(f, s, &code, "SIZE %s", lp) != 0) break;
            if (code == 213) {
                const char *v = s->last + 4;
                uint64_t sz = 0;
                while (*v >= '0' && *v <= '9') sz = sz * 10 + (uint64_t)(*v++ - '0');
                out->st[i].kind = XK_FILE;
                out->st[i].size = sz;
            }
        }
    }
done:
    nio_close(d);
    free(text);
    sess_give(f, s, bad_conn(rc));
    if (rc != 0) {
        dir_free(out);
        return rc;
    }
    *dir = out;
    return 0;
}

static int f_readdir(xfs_t *fs, void *dir, char *name, size_t cap, xstat_t *st) {
    ftp_dir_t *d = dir;
    (void)fs;
    if (d->at >= d->n) return 0;
    {
        size_t i = d->at++;
        if (!smbp_name_readable(d->names[i]) || strlen(d->names[i]) >= cap) return XE_BAD_NAME;
        memcpy(name, d->names[i], strlen(d->names[i]) + 1);
        *st = d->st[i];
    }
    return 1;
}

static void f_closedir(xfs_t *fs, void *dir) {
    (void)fs;
    dir_free(dir);
}

static int simple_cmd(ftp_t *f, const char *verb, const char *rel, int ok_code, int *code_out) {
    char p[SMBP_PATH_MAX];
    ftp_sess_t *s;
    int rc, code = 0;
    if ((rc = srv_path(f, rel, p, sizeof p)) != 0) return rc;
    if ((rc = sess_cmd(f, &s)) != 0) return rc;
    rc = ctl_cmd(f, s, &code, "%s %s", verb, p);
    if (rc == 0 && code != ok_code && !(ok_code == 250 && code == 200)) rc = code_err(code);
    if (code_out) *code_out = code;
    sess_give(f, s, bad_conn(rc));
    return rc;
}

static int f_mkdir(xfs_t *fs, const char *path) {
    ftp_t *f = fs->impl;
    int rc = simple_cmd(f, "MKD", path, 257, NULL);
    if (rc == XE_NOT_FOUND) {
        /* 550: there already, or not allowed */
        xstat_t st;
        rc = f_stat(fs, path, &st) == 0 ? XE_EXISTS : XE_ACCESS;
    }
    return rc;
}

static int f_unlink(xfs_t *fs, const char *path) { return simple_cmd(fs->impl, "DELE", path, 250, NULL); }

static int f_rmdir(xfs_t *fs, const char *path) { return simple_cmd(fs->impl, "RMD", path, 250, NULL); }

static int f_rename(xfs_t *fs, const char *from, const char *to, int replace) {
    ftp_t *f = fs->impl;
    char pf[SMBP_PATH_MAX], pt[SMBP_PATH_MAX];
    ftp_sess_t *s;
    xstat_t st;
    int rc, code = 0;
    if ((rc = srv_path(f, from, pf, sizeof pf)) != 0 || (rc = srv_path(f, to, pt, sizeof pt)) != 0) return rc;
    if ((rc = sess_cmd(f, &s)) != 0) return rc;
    /* most servers' RNTO replaces what is there: look first */
    rc = f_stat_srv(f, s, pt, &st);
    if (rc == 0) {
        if (!replace || st.kind == XK_DIR) rc = XE_EXISTS;
    } else if (rc == XE_NOT_FOUND) {
        rc = 0;
    }
    if (rc == 0) {
        int tried = 0;
    again:
        rc = ctl_cmd(f, s, &code, "RNFR %s", pf);
        if (rc == 0 && code != 350) rc = code_err(code);
        if (rc == 0) {
            rc = ctl_cmd(f, s, &code, "RNTO %s", pt);
            if (rc == 0 && code != 250) rc = code_err(code);
        }
        /* a server that refuses to rename over a file: the old one goes first */
        if (rc != 0 && !bad_conn(rc) && replace && !tried && f_stat_srv(f, s, pt, &st) == 0 && st.kind == XK_FILE) {
            tried = 1;
            if (ctl_cmd(f, s, &code, "DELE %s", pt) == 0 && code == 250) goto again;
        }
    }
    sess_give(f, s, bad_conn(rc));
    return rc;
}

static int f_open_read(xfs_t *fs, const char *path, void **fh) {
    ftp_t *f = fs->impl;
    ftp_fh_t *h;
    xstat_t st;
    int rc = f_stat(fs, path, &st);
    *fh = NULL;
    if (rc != 0) return rc;
    if (st.kind == XK_DIR) return XE_IS_DIR;
    h = calloc(1, sizeof *h);
    if (!h) return XE_NOMEM;
    if ((rc = srv_path(f, path, h->path, sizeof h->path)) != 0) {
        free(h);
        return rc;
    }
    *fh = h;
    return 0;
}

static long long f_pread(xfs_t *fs, void *fhp, void *buf, size_t n, uint64_t off) {
    ftp_t *f = fs->impl;
    ftp_fh_t *h = fhp;
    ftp_sess_t *s;
    size_t got = 0;
    int rc, code = 0, eof = 0;
    if (!h || h->write) return XE_BAD_REQUEST;
    if (h->ended && off >= h->end_at) return 0;
    if ((rc = sess_take(f, h, off, 1, &s)) != 0) return rc;
    if (!(s->xfer == X_RETR && s->owner == h && s->at == off)) {
        if (s->xfer != X_NONE && end_xfer(f, s) != 0) {
            sess_give(f, s, 1);
            return XE_DISCONNECTED;
        }
        if (off > 0) {
            if ((rc = ctl_cmd(f, s, &code, "REST %llu", (unsigned long long)off)) != 0) goto fail;
            if (code != 350) {
                rc = XE_NOT_SUPPORTED; /* no restart: no reads from the middle */
                goto fail;
            }
        }
        rc = data_open(f, s, &s->data, "RETR %s", h->path);
        if (rc != 0) goto fail;
        s->xfer = X_RETR;
        s->owner = h;
        s->at = off;
    }
    while (got < n) {
        long k = nio_read(s->data, (char *)buf + got, n - got);
        if (k == 0) {
            eof = 1;
            break;
        }
        if (k < 0) {
            rc = (int)k;
            goto fail;
        }
        got += (size_t)k;
    }
    s->at += got;
    if (eof) {
        nio_close(s->data);
        s->data = NULL;
        s->xfer = X_NONE;
        s->owner = NULL;
        rc = ctl_reply(f, s, &code, NULL, NULL);
        if (rc == 0 && code != 226 && code != 250) rc = code_err(code) == XE_NOT_FOUND ? XE_IO : code_err(code);
        if (rc != 0) goto fail;
        /* the server said the whole file was sent: this is its end */
        h->ended = 1;
        h->end_at = s->at;
    }
    sess_give(f, s, 0);
    return (long long)got;
fail:
    /* a transfer cut off midway leaves the session out of step: it goes */
    sess_give(f, s, bad_conn(rc) || s->xfer != X_NONE);
    return rc;
}

/* Every parked read of this handle is left for the next user of its session to end. */
static void forget_reads(ftp_t *f, const ftp_fh_t *h) {
    int i;
    pthread_mutex_lock(&f->mu);
    for (i = 0; i < f->n; i++)
        if (f->s[i] && f->s[i]->owner == h) f->s[i]->owner = NULL;
    pthread_mutex_unlock(&f->mu);
}

static int f_open_write(xfs_t *fs, const char *path, int resume, void **fh) {
    ftp_t *f = fs->impl;
    ftp_fh_t *h = calloc(1, sizeof *h);
    int rc;
    *fh = NULL;
    if (!h) return XE_NOMEM;
    h->write = 1;
    h->resume = resume;
    if ((rc = srv_path(f, path, h->path, sizeof h->path)) != 0) {
        free(h);
        return rc;
    }
    *fh = h;
    return 0;
}

/* The upload starts at `off` (REST off + STOR, or STOR for 0). */
static int stor_start(ftp_t *f, ftp_fh_t *h, uint64_t off) {
    int rc, code = 0;
    if ((rc = sess_cmd(f, &h->ws)) != 0) return rc;
    if (off > 0) {
        if ((rc = ctl_cmd(f, h->ws, &code, "REST %llu", (unsigned long long)off)) != 0) goto fail;
        if (code != 350) {
            rc = XE_NOT_SUPPORTED;
            goto fail;
        }
    }
    rc = data_open(f, h->ws, &h->ws->data, "STOR %s", h->path);
    if (rc != 0) goto fail;
    h->ws->xfer = X_STOR;
    h->wpos = off;
    return 0;
fail:
    sess_give(f, h->ws, bad_conn(rc));
    h->ws = NULL;
    return rc;
}

static long long f_pwrite(xfs_t *fs, void *fhp, const void *buf, size_t n, uint64_t off) {
    ftp_t *f = fs->impl;
    ftp_fh_t *h = fhp;
    int rc;
    if (!h || !h->write) return XE_BAD_REQUEST;
    if (!h->ws) {
        if (off > 0 && !h->resume) return XE_IO; /* a new file is written from its start */
        if ((rc = stor_start(f, h, off)) != 0) return rc;
    }
    if (off != h->wpos) return XE_IO; /* one stream, front to back */
    rc = nio_write(h->ws->data, buf, n);
    if (rc != 0) return rc;
    h->wpos += n;
    return (long long)n;
}

static int f_close(xfs_t *fs, void *fhp) {
    ftp_t *f = fs->impl;
    ftp_fh_t *h = fhp;
    int rc = 0, code = 0;
    if (!h) return 0;
    if (!h->write) {
        forget_reads(f, h);
        free(h);
        return 0;
    }
    if (!h->ws && !h->resume) rc = stor_start(f, h, 0); /* an empty file */
    if (h->ws) {
        ftp_sess_t *s = h->ws;
        if (rc == 0) rc = nio_flush(s->data);
        if (rc == 0) rc = nio_shutdown(s->data);
        nio_close(s->data);
        s->data = NULL;
        s->xfer = X_NONE;
        nio_set_timeout(s->ctl, COMMIT_MS);
        {
            int r2 = ctl_reply(f, s, &code, NULL, NULL);
            if (rc == 0) rc = r2;
        }
        nio_set_timeout(s->ctl, f->step_ms);
        if (rc == 0 && code != 226 && code != 250) rc = code_err(code) == XE_NOT_FOUND ? XE_IO : code_err(code);
        sess_give(f, s, bad_conn(rc));
    }
    free(h);
    return rc;
}

static int f_free_space(xfs_t *fs, const char *path, uint64_t *out) {
    (void)fs;
    (void)path;
    (void)out;
    return XE_NOT_SUPPORTED; /* FTP has no standard way to ask */
}

static int f_reconnect(xfs_t *fs) {
    ftp_t *f = fs->impl;
    ftp_sess_t *drop[FTP_SESS_MAX], *s;
    int i, k = 0, rc;
    pthread_mutex_lock(&f->mu);
    f->gen++;
    for (i = 0; i < f->n;) {
        if (f->s[i] && !f->s[i]->busy) {
            drop[k++] = f->s[i];
            memmove(&f->s[i], &f->s[i + 1], (size_t)(f->n - i - 1) * sizeof f->s[0]);
            f->n--;
        } else {
            if (f->s[i]) f->s[i]->gen = f->gen - 1; /* dropped when given back */
            i++;
        }
    }
    pthread_mutex_unlock(&f->mu);
    for (i = 0; i < k; i++) sess_free(drop[i]);
    rc = sess_cmd(f, &s);
    if (rc != 0) return rc;
    sess_give(f, s, 0);
    return 0;
}

static size_t f_chunk(xfs_t *fs) {
    (void)fs;
    return FTP_CHUNK;
}

static void f_close_read(xfs_t *fs, void *fh) { (void)f_close(fs, fh); }

static const xfs_ops_t FTP_OPS = {
    f_stat, f_opendir, f_readdir, f_closedir, f_mkdir, f_open_read, f_open_write, f_pread, f_pwrite, f_close,
    f_rename, f_unlink, f_rmdir, f_free_space, f_reconnect, f_chunk, NULL, NULL, NULL, f_close_read,
};

int ftpfs_open(xfs_t *fs, const rconn_t *c, char *detail, size_t detail_cap, rfs_cert_t *cert) {
    ftp_t *f = calloc(1, sizeof *f);
    ftp_sess_t *s = NULL;
    int rc;
    if (!f) return XE_NOMEM;
    f->c = *c;
    f->tls = c->proto == RP_FTPS;
    f->implicit = f->tls && c->port == FTP_IMPLICIT_PORT;
    f->step_ms = (c->timeout_s > 0 ? c->timeout_s : 10) * 1000;
    f->limit = FTP_SESS_MAX;
    pthread_mutex_init(&f->mu, NULL);
    pthread_cond_init(&f->cv, NULL);
    rc = sess_open(f, &s, detail, detail_cap, cert);
    if (rc != 0) {
        if (rc == XE_BUSY) {
            rc = XE_UNREACHABLE;
            if (detail && !detail[0]) snprintf(detail, detail_cap, "the server has too many connections");
        }
        rconn_clear(&f->c);
        pthread_mutex_destroy(&f->mu);
        pthread_cond_destroy(&f->cv);
        free(f);
        return rc;
    }
    s->gen = f->gen;
    f->s[0] = s;
    f->n = 1;
    fs->ops = &FTP_OPS;
    fs->impl = f;
    return 0;
}

void ftpfs_close(xfs_t *fs) {
    ftp_t *f = fs->impl;
    int i;
    if (!f) return;
    for (i = 0; i < f->n; i++) {
        if (!f->s[i]) continue;
        if (f->s[i]->xfer == X_NONE) {
            int code;
            nio_set_timeout(f->s[i]->ctl, 1000);
            (void)ctl_send(f->s[i], "QUIT");
            (void)code;
        }
        sess_free(f->s[i]);
    }
    rconn_clear(&f->c);
    pthread_mutex_destroy(&f->mu);
    pthread_cond_destroy(&f->cv);
    free(f);
    fs->impl = NULL;
}

const char *ftpfs_info(xfs_t *fs, char *buf, size_t cap) {
    ftp_t *f = fs->impl;
    snprintf(buf, cap, "%s%s %s%s", f->tls ? "FTPS" : "FTP", f->tls ? (f->implicit ? " implicit TLS1.2" : " TLS1.2") : "",
             f->feat & FTP_FEAT_MLST ? "MLSD" : "LIST", f->limit < FTP_SESS_MAX ? " (limited)" : "");
    return buf;
}
