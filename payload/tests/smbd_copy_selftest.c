/* Host self-test: the SMB daemon's copy state machine (payload/smb/smbd_copy.c) between an
 * in-memory "share" that can drop its connection on cue and the real local filesystem
 * (smbd_localfs.c) under a temp folder. Every case runs three times: with a share that reads several
 * blocks at once, answered out of order (#1017); with a big file read by a second thread one chunk at
 * a time (#1001); and with everything on one thread. */
#include <dirent.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#ifdef __APPLE__
#include <mach/mach.h>
#endif

#include "smbd_copy.h"
#include "smbd_fs.h"
#include "smbd_path.h"

static int g_fail;
#define CHECK(c)                                                         \
    do {                                                                 \
        if (!(c)) {                                                      \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #c); \
            g_fail++;                                                    \
        }                                                                \
    } while (0)

/* ---- the in-memory share ---- */

#define MAXN 256
typedef struct {
    int used;
    char path[SMBP_PATH_MAX];
    xkind_t kind;
    uint8_t *data;
    uint64_t size;
} node_t;

typedef struct {
    node_t n[MAXN];
    int connected;
    int reads;             /* pread calls so far */
    int writes;
    int drop_at_read;      /* the read with this number (1-based) drops the connection; 0 = never */
    int drop_at_write;
    int reconnect_fails;   /* this many reconnects fail first (-1: all) */
    int cancel_at_read;    /* sets *cancel on that read */
    volatile int *cancel;
    uint64_t free_bytes;   /* free_space answer; 0 = unknown */
    size_t chunk;
    int open_handles;
    int gen;               /* the connection's number: a handle of an earlier one is dead */
    int drop_at_read2;     /* a second drop, later in the same file */
    int drop_at_write2;
    int fail_at_read;      /* that read fails with fail_code (not a dropped connection) */
    int fail_at_write;
    int fail_code;
    int no_resume;         /* open_write(resume=1) is refused (a WebDAV server: no partial upload) */
    int resume_refused;    /* how often it was */
    int cancel_at_write;
    int short_reads;       /* every third read gives half of what was asked */
    unsigned read_delay_us;
    unsigned write_delay_us;
    uint64_t next_off;     /* where the next write must start: a file is written front to back */
    int gaps;              /* writes that did not start there */
    int counts;            /* this side feeds g_read_bytes / g_written_bytes */
    int64_t size_lie;      /* stat and listings say the size is this much more (or less) */
    /* the window (#1017) */
    int async;             /* read_window answers: several reads at once */
    int credits;           /* reads queued at once; 0 = WQ_MAX */
    int start_fail_at;     /* that read_start is refused with fail_code */
    int no_seek;           /* a read anywhere but 0 or where the handle's last read ended is refused
                            * (XE_NOT_SUPPORTED): a server with no Range / no REST */
    int seek_refused;      /* how often it was */
    size_t win_bs;         /* the window's block; 0 = chunk */
    int starts, busy, misuse, max_np, ooo, closes_nowait;
    unsigned rng;
#define WQ_MAX 64
    xread_t *q[WQ_MAX];
    void *qfh[WQ_MAX];
    unsigned qseq[WQ_MAX];
    unsigned seq;
    int np;
} mem_t;

/* How far the reads are ahead of the writes, over both sides of one copy (the test's own count:
 * the copy may hold COPY_PIPE_DEPTH chunks and no more). */
static uint64_t g_read_bytes, g_written_bytes, g_max_ahead;

typedef struct {
    int idx;
    int gen;       /* the connection it was opened on */
    uint64_t next; /* where its last read ended (no_seek) */
} mfh_t;

static node_t *find(mem_t *m, const char *p) {
    int i;
    for (i = 0; i < MAXN; i++)
        if (m->n[i].used && strcmp(m->n[i].path, p) == 0) return &m->n[i];
    return NULL;
}

static node_t *add(mem_t *m, const char *p, xkind_t k, const char *data, size_t size) {
    int i;
    for (i = 0; i < MAXN; i++) {
        if (!m->n[i].used) {
            node_t *x = &m->n[i];
            memset(x, 0, sizeof *x);
            x->used = 1;
            snprintf(x->path, sizeof x->path, "%s", p);
            x->kind = k;
            if (size) {
                x->data = malloc(size);
                memcpy(x->data, data, size);
            }
            x->size = size;
            return x;
        }
    }
    return NULL;
}

static void del(node_t *x) {
    free(x->data);
    memset(x, 0, sizeof *x);
}

#define M(fs) ((mem_t *)(fs)->impl)

static int parent_ok(mem_t *m, const char *p) {
    char par[SMBP_PATH_MAX];
    node_t *x;
    smbp_parent(p, par, sizeof par);
    if (!par[0]) return 1;
    x = find(m, par);
    return x && x->kind == XK_DIR;
}

static int m_stat(xfs_t *fs, const char *p, xstat_t *st) {
    node_t *x;
    if (!M(fs)->connected) return XE_DISCONNECTED;
    if (!p[0]) {
        st->kind = XK_DIR;
        st->size = 0;
        return 0;
    }
    x = find(M(fs), p);
    if (!x) return XE_NOT_FOUND;
    st->kind = x->kind;
    st->size = x->size;
    if (x->kind == XK_FILE) st->size = (uint64_t)((int64_t)x->size + M(fs)->size_lie);
    st->mtime = 0;
    return 0;
}

typedef struct {
    char dir[SMBP_PATH_MAX];
    int at;
} mdir_t;

static int m_opendir(xfs_t *fs, const char *p, void **d) {
    mdir_t *md;
    xstat_t st;
    int rc = m_stat(fs, p, &st);
    if (rc) return rc;
    if (st.kind != XK_DIR) return XE_NOT_DIR;
    md = calloc(1, sizeof *md);
    snprintf(md->dir, sizeof md->dir, "%s", p);
    *d = md;
    return 0;
}

static int m_readdir(xfs_t *fs, void *d, char *name, size_t cap, xstat_t *st) {
    mdir_t *md = d;
    mem_t *m = M(fs);
    if (!m->connected) return XE_DISCONNECTED;
    for (; md->at < MAXN; md->at++) {
        node_t *x = &m->n[md->at];
        char par[SMBP_PATH_MAX];
        if (!x->used) continue;
        smbp_parent(x->path, par, sizeof par);
        if (strcmp(par, md->dir) != 0) continue;
        if (strlen(smbp_base(x->path)) >= cap) { /* like smbd_smbfs.c: an error for this entry */
            md->at++;
            return XE_BAD_NAME;
        }
        snprintf(name, cap, "%s", smbp_base(x->path));
        st->kind = x->kind;
        st->size = x->size;
        if (x->kind == XK_FILE) st->size = (uint64_t)((int64_t)x->size + m->size_lie);
        md->at++;
        return 1;
    }
    return 0;
}

static void m_closedir(xfs_t *fs, void *d) {
    (void)fs;
    free(d);
}

static int m_mkdir(xfs_t *fs, const char *p) {
    mem_t *m = M(fs);
    if (!m->connected) return XE_DISCONNECTED;
    if (find(m, p)) return XE_EXISTS;
    if (!parent_ok(m, p)) return XE_NOT_FOUND;
    add(m, p, XK_DIR, NULL, 0);
    return 0;
}

static int m_open(xfs_t *fs, const char *p, int write, int trunc, void **fh) {
    mem_t *m = M(fs);
    node_t *x;
    mfh_t *h;
    if (!m->connected) return XE_DISCONNECTED;
    x = find(m, p);
    if (!x) {
        if (!write) return XE_NOT_FOUND;
        if (!parent_ok(m, p)) return XE_NOT_FOUND;
        x = add(m, p, XK_FILE, NULL, 0);
    } else if (x->kind == XK_DIR) {
        return XE_IS_DIR;
    } else if (trunc) {
        free(x->data);
        x->data = NULL;
        x->size = 0;
    }
    h = calloc(1, sizeof *h);
    h->idx = (int)(x - m->n);
    h->gen = m->gen;
    if (write && trunc) m->next_off = 0;
    m->open_handles++;
    *fh = h;
    return 0;
}

static int m_open_read(xfs_t *fs, const char *p, void **fh) { return m_open(fs, p, 0, 0, fh); }
static int m_open_write(xfs_t *fs, const char *p, int resume, void **fh) {
    if (resume && M(fs)->no_resume) {
        M(fs)->resume_refused++;
        return XE_NOT_SUPPORTED;
    }
    return m_open(fs, p, 1, !resume, fh);
}

static long long m_pread(xfs_t *fs, void *fh, void *buf, size_t n, uint64_t off) {
    mem_t *m = M(fs);
    mfh_t *h = fh;
    node_t *x;
    m->reads++;
    if (m->read_delay_us) usleep(m->read_delay_us);
    if (m->cancel_at_read && m->reads == m->cancel_at_read && m->cancel) __atomic_store_n(m->cancel, 1, __ATOMIC_RELAXED);
    if (m->drop_at_read && (m->reads == m->drop_at_read || m->reads == m->drop_at_read2)) m->connected = 0;
    if (!m->connected || h->gen != m->gen) return XE_DISCONNECTED;
    if (m->fail_at_read && m->reads == m->fail_at_read) return m->fail_code;
    x = &m->n[h->idx];
    if (m->no_seek && off != 0 && off != h->next) {
        m->seek_refused++;
        return XE_NOT_SUPPORTED;
    }
    if (off >= x->size) return 0;
    if (n > x->size - off) n = (size_t)(x->size - off);
    if (m->short_reads && n > 3 && (m->reads % 3) == 0) n = n / 2;
    memcpy(buf, x->data + off, n);
    if (m->counts) {
        uint64_t r = __atomic_add_fetch(&g_read_bytes, n, __ATOMIC_SEQ_CST);
        uint64_t w = __atomic_load_n(&g_written_bytes, __ATOMIC_SEQ_CST);
        /* w may have moved on since: the difference is then only smaller than it was */
        if (r > w && r - w > g_max_ahead) g_max_ahead = r - w;
    }
    h->next = off + n;
    return (long long)n;
}

static long long m_pwrite(xfs_t *fs, void *fh, const void *buf, size_t n, uint64_t off) {
    mem_t *m = M(fs);
    mfh_t *h = fh;
    node_t *x;
    m->writes++;
    if (m->write_delay_us) usleep(m->write_delay_us);
    if (m->cancel_at_write && m->writes == m->cancel_at_write && m->cancel) __atomic_store_n(m->cancel, 1, __ATOMIC_RELAXED);
    if (m->drop_at_write && (m->writes == m->drop_at_write || m->writes == m->drop_at_write2)) m->connected = 0;
    if (!m->connected || h->gen != m->gen) return XE_DISCONNECTED;
    if (m->fail_at_write && m->writes == m->fail_at_write) return m->fail_code;
    if (off != m->next_off) m->gaps++;
    x = &m->n[h->idx];
    if (off + n > x->size) {
        x->data = realloc(x->data, (size_t)(off + n));
        if (off > x->size) memset(x->data + x->size, 0, (size_t)(off - x->size));
        x->size = off + n;
    }
    /* a short write once in a while, to exercise the loop */
    if (n > 3 && (m->writes % 5) == 0) n = n / 2;
    memcpy(x->data + off, buf, n);
    m->next_off = off + n;
    if (m->counts) (void)__atomic_add_fetch(&g_written_bytes, n, __ATOMIC_SEQ_CST);
    return (long long)n;
}

static int m_close(xfs_t *fs, void *fh) {
    M(fs)->open_handles--;
    free(fh);
    return 0;
}

static int m_rename(xfs_t *fs, const char *from, const char *to, int replace) {
    mem_t *m = M(fs);
    node_t *a, *b;
    if (!m->connected) return XE_DISCONNECTED;
    a = find(m, from);
    if (!a) return XE_NOT_FOUND;
    b = find(m, to);
    if (b) {
        if (!replace) return XE_EXISTS;
        del(b);
    }
    snprintf(a->path, sizeof a->path, "%s", to);
    return 0;
}

static int m_unlink(xfs_t *fs, const char *p) {
    mem_t *m = M(fs);
    node_t *x;
    if (!m->connected) return XE_DISCONNECTED;
    x = find(m, p);
    if (!x) return XE_NOT_FOUND;
    if (x->kind == XK_DIR) return XE_IS_DIR;
    del(x);
    return 0;
}

static int m_rmdir(xfs_t *fs, const char *p) {
    mem_t *m = M(fs);
    node_t *x;
    int i;
    if (!m->connected) return XE_DISCONNECTED;
    x = find(m, p);
    if (!x) return XE_NOT_FOUND;
    for (i = 0; i < MAXN; i++) {
        char par[SMBP_PATH_MAX];
        if (!m->n[i].used) continue;
        smbp_parent(m->n[i].path, par, sizeof par);
        if (strcmp(par, p) == 0) return XE_EXISTS;
    }
    del(x);
    return 0;
}

static int m_free(xfs_t *fs, const char *p, uint64_t *out) {
    (void)p;
    if (!M(fs)->free_bytes) return XE_IO;
    *out = M(fs)->free_bytes;
    return 0;
}

static int m_reconnect(xfs_t *fs) {
    mem_t *m = M(fs);
    if (m->reconnect_fails < 0) return XE_UNREACHABLE;
    if (m->reconnect_fails > 0) {
        m->reconnect_fails--;
        return XE_UNREACHABLE;
    }
    m->connected = 1;
    m->gen++; /* every handle of the old connection is now dead */
    return 0;
}

static size_t m_chunk(xfs_t *fs) { return M(fs)->chunk; }

/* ---- the share's window (#1017): reads queued, then answered in a shuffled order ----
 * Each answer goes through m_pread, so every fault above (drops, failures, short reads, delays,
 * cancels) lands on window reads as well. A drop fails every queued read at once, like a closed
 * socket. `credits` caps the reads queued at once ("not now" past it). */

static size_t m_read_window(xfs_t *fs) {
    mem_t *m = M(fs);
    return m->async ? (m->win_bs ? m->win_bs : m->chunk) : 0;
}

static int m_read_start(xfs_t *fs, void *fh, xread_t *r) {
    mem_t *m = M(fs);
    mfh_t *h = fh;
    if (!m->connected || h->gen != m->gen) return XE_DISCONNECTED;
    m->starts++;
    if (m->start_fail_at && m->starts == m->start_fail_at) return m->fail_code;
    if (!r->len || r->done) m->misuse++;
    if (m->np >= (m->credits ? m->credits : WQ_MAX)) {
        m->busy++;
        return 1;
    }
    m->q[m->np] = r;
    m->qfh[m->np] = fh;
    m->qseq[m->np] = m->seq++;
    m->np++;
    if (m->np > m->max_np) m->max_np = m->np;
    return 0;
}

static int m_read_wait(xfs_t *fs) {
    mem_t *m = M(fs);
    int k, i, done = 0;
    if (m->np == 0) return 0;
    /* one or two answers per wait, picked at random among those queued */
    for (k = 0; k < 2 && m->np > 0; k++) {
        long long got;
        xread_t *r;
        int oldest = 0;
        m->rng = m->rng * 1103515245u + 12345u;
        i = (int)((m->rng >> 16) % (unsigned)m->np);
        for (oldest = 0; oldest < m->np; oldest++)
            if (m->qseq[oldest] < m->qseq[i]) break;
        if (oldest < m->np) m->ooo++; /* answered before one queued earlier */
        r = m->q[i];
        got = m_pread(fs, m->qfh[i], r->buf, r->len, r->off);
        m->np--;
        m->q[i] = m->q[m->np];
        m->qfh[i] = m->qfh[m->np];
        m->qseq[i] = m->qseq[m->np];
        r->got = got;
        r->done = 1;
        done++;
        if (got == XE_DISCONNECTED) {
            while (m->np > 0) {
                m->np--;
                m->q[m->np]->got = XE_DISCONNECTED;
                m->q[m->np]->done = 1;
            }
            return XE_DISCONNECTED;
        }
        if ((m->rng >> 8) & 1) break;
    }
    return done ? 0 : XE_IO;
}

static void m_close_read(xfs_t *fs, void *fh) {
    M(fs)->closes_nowait++;
    (void)m_close(fs, fh);
}

static const xfs_ops_t k_mem = {
    m_stat, m_opendir, m_readdir, m_closedir, m_mkdir, m_open_read, m_open_write, m_pread, m_pwrite, m_close,
    m_rename, m_unlink, m_rmdir, m_free, m_reconnect, m_chunk, m_read_window, m_read_start, m_read_wait,
    m_close_read,
};

/* 1: shares read with a window (the first pass of every case). */
static int g_window;

static void mem_init(xfs_t *fs, mem_t *m) {
    memset(m, 0, sizeof *m);
    m->connected = 1;
    m->gen = 1;
    m->chunk = 7; /* tiny chunks: many reads per file */
    m->async = g_window;
    m->rng = 12345u;
    fs->ops = &k_mem;
    fs->impl = m;
}

static void mem_free(mem_t *m) {
    int i;
    for (i = 0; i < MAXN; i++)
        if (m->n[i].used) del(&m->n[i]);
}

/* ---- helpers ---- */

static char g_tmp[512];

static void no_sleep(unsigned s) { (void)s; }

/* 1: every file on the calling thread only (the second pass of every case). */
static int g_no_pipe;

static void rm_rf(const char *p) {
    struct stat st;
    if (lstat(p, &st) != 0) return;
    if (S_ISDIR(st.st_mode)) {
        DIR *d = opendir(p);
        struct dirent *e;
        while (d && (e = readdir(d))) {
            char c[2048];
            if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
            snprintf(c, sizeof c, "%s/%s", p, e->d_name);
            rm_rf(c);
        }
        if (d) closedir(d);
        rmdir(p);
    } else {
        unlink(p);
    }
}

static int read_file(const char *p, char *buf, size_t cap) {
    FILE *f = fopen(p, "rb");
    size_t n;
    if (!f) return -1;
    n = fread(buf, 1, cap - 1, f);
    fclose(f);
    buf[n] = '\0';
    return (int)n;
}

static void write_file(const char *p, const char *s) {
    FILE *f = fopen(p, "wb");
    fputs(s, f);
    fclose(f);
}

static int exists(const char *p) {
    struct stat st;
    return lstat(p, &st) == 0;
}

/* Any "*.ps5u-part" left under p. */
static int parts_under(const char *p) {
    struct stat st;
    int n = 0;
    if (lstat(p, &st) != 0) return 0;
    if (S_ISDIR(st.st_mode)) {
        DIR *d = opendir(p);
        struct dirent *e;
        while (d && (e = readdir(d))) {
            char c[2048];
            if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
            snprintf(c, sizeof c, "%s/%s", p, e->d_name);
            n += parts_under(c);
        }
        if (d) closedir(d);
        return n;
    }
    return strstr(p, SMBP_PART_SUFFIX) != NULL;
}

static int mem_parts(mem_t *m) {
    int i, n = 0;
    for (i = 0; i < MAXN; i++)
        if (m->n[i].used && strstr(m->n[i].path, SMBP_PART_SUFFIX)) n++;
    return n;
}

static void lp(char *out, const char *rel) { snprintf(out, 1024, "%s/%s", g_tmp, rel); }

static const char k_big[] = "The quick brown fox jumps over the lazy dog, 0123456789 and then some more bytes.";

static void share_tree(mem_t *m) {
    add(m, "Games", XK_DIR, NULL, 0);
    add(m, "Games/中文 文件夹", XK_DIR, NULL, 0);
    add(m, "Games/中文 文件夹/存档.bin", XK_FILE, k_big, sizeof k_big - 1);
    add(m, "Games/中文 文件夹/empty.txt", XK_FILE, "", 0);
    add(m, "Games/top.txt", XK_FILE, "top", 3);
    add(m, "Games/._top.txt", XK_FILE, "apple", 5);
    add(m, "Games/.DS_Store", XK_FILE, "ds", 2);
    add(m, "Games/link", XK_OTHER, NULL, 0);
    add(m, "one.bin", XK_FILE, k_big, sizeof k_big - 1);
}

/* ---- tests ---- */

static void t_download_file(void) {
    xfs_t src, dst;
    mem_t m;
    copy_progress_t pr;
    copy_opts_t o = {0};
    char d[1024], buf[256], failed[256];
    int rc;
    mem_init(&src, &m);
    share_tree(&m);
    localfs_init(&dst);
    o.sleep_s = no_sleep;
    o.no_pipe = g_no_pipe;
    lp(d, "one.bin");
    memset(&pr, 0, sizeof pr);
    rc = copy_run(&src, "one.bin", &dst, d, &o, &pr, failed, sizeof failed);
    CHECK(rc == 0);
    CHECK(read_file(d, buf, sizeof buf) == (int)sizeof k_big - 1 && strcmp(buf, k_big) == 0);
    CHECK(pr.bytes_done == sizeof k_big - 1 && pr.bytes_total == sizeof k_big - 1);
    CHECK(pr.files_done == 1 && pr.files_total == 1);
    CHECK(parts_under(g_tmp) == 0);
    CHECK(m.open_handles == 0);
    /* again without overwrite: refused, file untouched */
    write_file(d, "mine");
    memset(&pr, 0, sizeof pr);
    rc = copy_run(&src, "one.bin", &dst, d, &o, &pr, failed, sizeof failed);
    CHECK(rc == XE_EXISTS);
    CHECK(read_file(d, buf, sizeof buf) == 4 && strcmp(buf, "mine") == 0);
    /* with overwrite: replaced */
    o.overwrite = 1;
    memset(&pr, 0, sizeof pr);
    rc = copy_run(&src, "one.bin", &dst, d, &o, &pr, failed, sizeof failed);
    CHECK(rc == 0 && read_file(d, buf, sizeof buf) > 0 && strcmp(buf, k_big) == 0);
    CHECK(parts_under(g_tmp) == 0);
    /* a missing source names itself */
    memset(&pr, 0, sizeof pr);
    rc = copy_run(&src, "nope.bin", &dst, d, &o, &pr, failed, sizeof failed);
    CHECK(rc == XE_NOT_FOUND && strcmp(failed, "nope.bin") == 0);
    unlink(d);
    mem_free(&m);
}

static void t_download_tree(void) {
    xfs_t src, dst;
    mem_t m;
    copy_progress_t pr;
    copy_opts_t o = {0};
    char d[1024], f[1024], buf[256], failed[256];
    int rc;
    mem_init(&src, &m);
    share_tree(&m);
    localfs_init(&dst);
    o.sleep_s = no_sleep;
    o.no_pipe = g_no_pipe;
    o.skip_mac_metadata = 1;
    lp(d, "游戏");
    memset(&pr, 0, sizeof pr);
    rc = copy_run(&src, "Games", &dst, d, &o, &pr, failed, sizeof failed);
    CHECK(rc == 0);
    CHECK(pr.files_total == 3 && pr.files_done == 3);
    CHECK(pr.skipped == 3); /* the link, ._top.txt and .DS_Store: counted once, not per pass */
    CHECK(pr.bytes_total == sizeof k_big - 1 + 3 && pr.bytes_done == pr.bytes_total);
    lp(f, "游戏/中文 文件夹/存档.bin");
    CHECK(read_file(f, buf, sizeof buf) > 0 && strcmp(buf, k_big) == 0);
    lp(f, "游戏/中文 文件夹/empty.txt");
    CHECK(exists(f) && read_file(f, buf, sizeof buf) == 0);
    lp(f, "游戏/._top.txt");
    CHECK(!exists(f));
    lp(f, "游戏/.DS_Store");
    CHECK(!exists(f));
    lp(f, "游戏/link");
    CHECK(!exists(f));
    CHECK(parts_under(g_tmp) == 0);
    /* the folder exists now: refused at the top without overwrite, merged with it */
    memset(&pr, 0, sizeof pr);
    rc = copy_run(&src, "Games", &dst, d, &o, &pr, failed, sizeof failed);
    CHECK(rc == XE_EXISTS);
    lp(f, "游戏/top.txt");
    write_file(f, "old");
    o.overwrite = 1;
    memset(&pr, 0, sizeof pr);
    rc = copy_run(&src, "Games", &dst, d, &o, &pr, failed, sizeof failed);
    CHECK(rc == 0 && read_file(f, buf, sizeof buf) == 3 && strcmp(buf, "top") == 0);
    rm_rf(d);
    mem_free(&m);
}

static void t_drop_and_resume(void) {
    xfs_t src, dst;
    mem_t m;
    copy_progress_t pr;
    copy_opts_t o = {0};
    char d[1024], buf[256], failed[256];
    int rc;
    mem_init(&src, &m);
    share_tree(&m);
    localfs_init(&dst);
    o.sleep_s = no_sleep;
    o.no_pipe = g_no_pipe;
    lp(d, "resumed.bin");
    m.drop_at_read = 4; /* mid-file */
    memset(&pr, 0, sizeof pr);
    rc = copy_run(&src, "one.bin", &dst, d, &o, &pr, failed, sizeof failed);
    CHECK(rc == 0);
    CHECK(pr.reconnects == 1);
    CHECK(read_file(d, buf, sizeof buf) == (int)sizeof k_big - 1 && strcmp(buf, k_big) == 0);
    CHECK(pr.bytes_done == sizeof k_big - 1); /* nothing counted twice */
    CHECK(parts_under(g_tmp) == 0);
    unlink(d);

    /* a share that never comes back: the copy fails cleanly, no part file, no destination */
    m.connected = 1;
    m.reads = 0;
    m.drop_at_read = 3;
    m.reconnect_fails = -1;
    memset(&pr, 0, sizeof pr);
    rc = copy_run(&src, "one.bin", &dst, d, &o, &pr, failed, sizeof failed);
    CHECK(rc == XE_DISCONNECTED);
    CHECK(!exists(d));
    CHECK(parts_under(g_tmp) == 0);
    CHECK(strcmp(failed, "one.bin") == 0);

    /* comes back on the third try */
    m.connected = 1;
    m.reads = 0;
    m.drop_at_read = 2;
    m.reconnect_fails = 2;
    memset(&pr, 0, sizeof pr);
    rc = copy_run(&src, "one.bin", &dst, d, &o, &pr, failed, sizeof failed);
    CHECK(rc == 0 && pr.reconnects == 1);
    unlink(d);
    mem_free(&m);
}

static void t_cancel(void) {
    xfs_t src, dst;
    mem_t m;
    copy_progress_t pr;
    copy_opts_t o = {0};
    char d[1024], failed[256];
    int rc;
    mem_init(&src, &m);
    share_tree(&m);
    localfs_init(&dst);
    o.sleep_s = no_sleep;
    o.no_pipe = g_no_pipe;
    lp(d, "cancelled");
    memset(&pr, 0, sizeof pr);
    m.cancel = &pr.cancel;
    m.cancel_at_read = 5;
    rc = copy_run(&src, "Games", &dst, d, &o, &pr, failed, sizeof failed);
    CHECK(rc == XE_CANCELLED);
    CHECK(parts_under(g_tmp) == 0);
    CHECK(m.open_handles == 0);
    rm_rf(d);
    mem_free(&m);
}

static void t_no_space(void) {
    xfs_t src, dst;
    mem_t ms, md;
    copy_progress_t pr;
    copy_opts_t o = {0};
    char failed[256];
    int rc;
    mem_init(&src, &ms);
    share_tree(&ms);
    mem_init(&dst, &md);
    md.free_bytes = 10;
    o.sleep_s = no_sleep;
    o.no_pipe = g_no_pipe;
    memset(&pr, 0, sizeof pr);
    rc = copy_run(&src, "one.bin", &dst, "one.bin", &o, &pr, failed, sizeof failed);
    CHECK(rc == XE_NO_SPACE);
    CHECK(!find(&md, "one.bin"));
    mem_free(&ms);
    mem_free(&md);
}

static void t_upload(void) {
    xfs_t src, dst;
    mem_t m;
    copy_progress_t pr;
    copy_opts_t o = {0};
    char s[1024], f[1024], failed[256];
    node_t *x;
    int rc;
    mem_init(&dst, &m);
    localfs_init(&src);
    o.sleep_s = no_sleep;
    o.no_pipe = g_no_pipe;
    lp(s, "up");
    mkdir(s, 0777);
    lp(f, "up/sub");
    mkdir(f, 0777);
    lp(f, "up/sub/naïve.txt");
    write_file(f, k_big);
    lp(f, "up/a.txt");
    write_file(f, "alpha");
    lp(f, "up/sl");
    (void)symlink("/etc/passwd", f); /* a link is never followed */
    m.drop_at_write = 3;
    memset(&pr, 0, sizeof pr);
    rc = copy_run(&src, s, &dst, "Backup/up", &o, &pr, failed, sizeof failed);
    CHECK(rc == XE_NOT_FOUND); /* "Backup" is not there */
    add(&m, "Backup", XK_DIR, NULL, 0);
    m.connected = 1;
    memset(&pr, 0, sizeof pr);
    rc = copy_run(&src, s, &dst, "Backup/up", &o, &pr, failed, sizeof failed);
    CHECK(rc == 0);
    CHECK(pr.reconnects >= 1);
    CHECK(pr.skipped == 1); /* the link: a move must keep this source (#953) */
    CHECK(pr.files_total == 2);
    x = find(&m, "Backup/up/sub/naïve.txt");
    CHECK(x && x->size == sizeof k_big - 1 && memcmp(x->data, k_big, x->size) == 0);
    x = find(&m, "Backup/up/a.txt");
    CHECK(x && x->size == 5 && memcmp(x->data, "alpha", 5) == 0);
    CHECK(!find(&m, "Backup/up/sl"));
    CHECK(mem_parts(&m) == 0);
    /* remove the tree on the share */
    memset(&pr, 0, sizeof pr);
    rc = copy_remove_tree(&dst, "Backup/up", &pr);
    CHECK(rc == 0 && !find(&m, "Backup/up") && !find(&m, "Backup/up/a.txt") && find(&m, "Backup"));
    CHECK(copy_remove_tree(&dst, "Backup/nothing", &pr) == XE_NOT_FOUND);
    rm_rf(s);
    mem_free(&m);
}

/* A destination that cannot go on with a file where it broke (WebDAV): that file is written again
 * from its start, and the copy ends complete, counting each byte once. */
static void t_upload_restart(void) {
    xfs_t src, dst;
    mem_t m;
    copy_progress_t pr;
    copy_opts_t o = {0};
    char s[1024], f[1024], failed[256];
    node_t *x;
    int rc;
    mem_init(&dst, &m);
    localfs_init(&src);
    o.sleep_s = no_sleep;
    o.no_pipe = g_no_pipe;
    lp(s, "uprs");
    mkdir(s, 0777);
    lp(f, "uprs/big.bin");
    write_file(f, k_big);
    lp(f, "uprs/a.txt");
    write_file(f, "alpha");
    add(&m, "Backup", XK_DIR, NULL, 0);
    m.no_resume = 1;
    m.drop_at_write = 3;
    memset(&pr, 0, sizeof pr);
    rc = copy_run(&src, s, &dst, "Backup/uprs", &o, &pr, failed, sizeof failed);
    CHECK(rc == 0);
    CHECK(m.resume_refused >= 1 && pr.reconnects >= 1);
    x = find(&m, "Backup/uprs/big.bin");
    CHECK(x && x->size == sizeof k_big - 1 && memcmp(x->data, k_big, x->size) == 0);
    CHECK(pr.bytes_done == pr.bytes_total && pr.files_done == 2);
    CHECK(mem_parts(&m) == 0);
    rm_rf(s);
    mem_free(&m);
}

static void t_depth(void) {
    xfs_t src, dst;
    mem_t m;
    copy_progress_t pr;
    copy_opts_t o = {0};
    char p[SMBP_PATH_MAX] = "", d[1024], failed[256];
    int i, rc;
    mem_init(&src, &m);
    localfs_init(&dst);
    o.sleep_s = no_sleep;
    o.no_pipe = g_no_pipe;
    for (i = 0; i < COPY_MAX_DEPTH + 3; i++) {
        size_t l = strlen(p);
        snprintf(p + l, sizeof p - l, "%sd", l ? "/" : "");
        add(&m, p, XK_DIR, NULL, 0);
    }
    lp(d, "deep");
    memset(&pr, 0, sizeof pr);
    rc = copy_run(&src, "d", &dst, d, &o, &pr, failed, sizeof failed);
    CHECK(rc == XE_TOO_DEEP);
    rm_rf(d);
    mem_free(&m);
}

/* A name longer than 255 bytes on the share (100 CJK characters are 300 UTF-8 bytes): the folder
 * copy fails and names the folder, never reports done with the file missing. */
static void t_long_name(void) {
    xfs_t src, dst;
    mem_t m;
    copy_progress_t pr;
    copy_opts_t o = {0};
    char d[1024], longp[SMBP_PATH_MAX], failed[256];
    int i, rc;
    mem_init(&src, &m);
    localfs_init(&dst);
    o.sleep_s = no_sleep;
    o.no_pipe = g_no_pipe;
    add(&m, "Long", XK_DIR, NULL, 0);
    add(&m, "Long/a.txt", XK_FILE, "a", 1);
    snprintf(longp, sizeof longp, "Long/");
    for (i = 0; i < 100; i++) strcat(longp, "\xe6\x96\x87"); /* 文 */
    add(&m, longp, XK_FILE, "b", 1);
    lp(d, "long");
    memset(&pr, 0, sizeof pr);
    failed[0] = '\0';
    rc = copy_run(&src, "Long", &dst, d, &o, &pr, failed, sizeof failed);
    CHECK(rc == XE_BAD_NAME);
    CHECK(strcmp(failed, "Long") == 0);
    rm_rf(d);
    mem_free(&m);
}

/* ---- a big file: the reader thread (#1001) ---- */

#define BIG_LEN (300u * 1000u + 13u)

/* Bytes that repeat nowhere near a chunk's length: a chunk written at the wrong place shows. */
static uint8_t *big_bytes(void) {
    uint8_t *b = malloc(BIG_LEN);
    uint32_t x = 0x9E3779B9u;
    size_t i;
    for (i = 0; i < BIG_LEN; i++) {
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        b[i] = (uint8_t)(x >> 11);
    }
    return b;
}

static void counts_reset(void) { g_read_bytes = g_written_bytes = g_max_ahead = 0; }

/* The reader threads a copy started (copy_opts_t.thread_start runs first on each), and the
 * process's threads now: a copy that returned, however it ended, has joined its reader (#1017:
 * the read-ahead frees its thread on every way out). -1 when this system cannot say. */
static int g_readers;
static void reader_started(void) { __atomic_add_fetch(&g_readers, 1, __ATOMIC_RELAXED); }
static int thread_count(void) {
#ifdef __APPLE__
    thread_act_array_t list;
    mach_msg_type_number_t n = 0;
    unsigned i;
    if (task_threads(mach_task_self(), &list, &n) != KERN_SUCCESS) return -1;
    for (i = 0; i < n; i++) mach_port_deallocate(mach_task_self(), list[i]);
    vm_deallocate(mach_task_self(), (vm_address_t)list, n * sizeof list[0]);
    return (int)n;
#else
    DIR *d = opendir("/proc/self/task");
    struct dirent *e;
    int n = 0;
    if (!d) return -1;
    while ((e = readdir(d)) != NULL)
        if (e->d_name[0] != '.') n++;
    closedir(d);
    return n;
#endif
}

typedef struct {
    xfs_t src, dst;
    mem_t ms, md;
    copy_progress_t pr;
    copy_opts_t o;
    uint8_t *big;
    char failed[256];
} big_t;

/* A share holding big.bin, and an empty second share to copy it to. */
static void big_init(big_t *t, size_t chunk) {
    memset(t, 0, sizeof *t);
    t->big = big_bytes();
    mem_init(&t->src, &t->ms);
    mem_init(&t->dst, &t->md);
    t->ms.chunk = t->md.chunk = chunk;
    t->ms.counts = t->md.counts = 1;
    add(&t->ms, "big.bin", XK_FILE, (const char *)t->big, BIG_LEN);
    t->o.sleep_s = no_sleep;
    t->o.no_pipe = g_no_pipe;
    t->o.thread_start = reader_started;
    t->ms.cancel = t->md.cancel = &t->pr.cancel;
    counts_reset();
    g_readers = 0;
}

static void big_done(big_t *t) {
    mem_free(&t->ms);
    mem_free(&t->md);
    free(t->big);
}

static int big_same(big_t *t, const char *name) {
    node_t *x = find(&t->md, name);
    return x && x->size == BIG_LEN && memcmp(x->data, t->big, BIG_LEN) == 0;
}

/* The copy, and on its way out: the reader it started (read-ahead on) has ended, and none ran with it off.
 * A joined thread can still be counted for a moment while the system tears it down (macOS), so the
 * count is given up to two seconds to come back; a reader left running never would. The count is the
 * whole process's, so a thread from an earlier test that ends meanwhile makes it lower, never higher:
 * only more threads than before means a reader was left running. */
static int big_run(big_t *t) {
    int before = thread_count(), rc, after, waited = 0;
    rc = copy_run(&t->src, "big.bin", &t->dst, "big.bin", &t->o, &t->pr, t->failed, sizeof t->failed);
    while ((after = thread_count()) > before && waited < 2000) {
        usleep(1000);
        waited++;
    }
    CHECK(before < 0 || after <= before);
    CHECK(g_no_pipe ? g_readers == 0 : g_readers >= 1);
    return rc;
}

/* The bytes arrive whole and in order whichever side is the slow one, with short reads and short
 * writes, and never more than the ring's chunks are held. */
static void t_big_order_and_bound(void) {
    static const size_t chunks[] = { 1000, 4096, 1, 65536 };
    size_t k;
    for (k = 0; k < sizeof chunks / sizeof chunks[0]; k++) {
        int slow;
        for (slow = 0; slow < 3; slow++) {
            big_t t;
            size_t chunk = chunks[k];
            if (chunk == 1 && slow) continue; /* 300 000 one-byte chunks: once is enough */
            big_init(&t, chunk);
            t.ms.short_reads = 1;
            if (chunk > 1) {
                if (slow == 1) t.md.write_delay_us = 150; /* the reader runs ahead and must wait */
                if (slow == 2) t.ms.read_delay_us = 150;  /* the writer runs dry and must wait */
            }
            CHECK(big_run(&t) == 0);
            CHECK(big_same(&t, "big.bin"));
            CHECK(t.md.gaps == 0); /* front to back, every write where the last one ended */
            CHECK(t.pr.bytes_done == BIG_LEN && t.pr.files_done == 1);
            CHECK(mem_parts(&t.md) == 0);
            CHECK(t.ms.open_handles == 0 && t.md.open_handles == 0);
            CHECK(g_read_bytes == BIG_LEN && g_written_bytes == BIG_LEN);
            CHECK(g_max_ahead <= (uint64_t)(g_window ? COPY_WIN_BLOCKS : COPY_PIPE_DEPTH) * chunk);
            if (g_no_pipe) CHECK(g_max_ahead <= chunk);
            /* a slow destination: the reader really was ahead of it, by more than one chunk */
            else if (slow == 1 && chunk <= 4096) CHECK(g_max_ahead > chunk);
            big_done(&t);
        }
    }
}

/* Lengths around where the reader thread takes over: nothing lost or doubled at the hand-over. */
static void t_big_boundaries(void) {
    static const long deltas[] = { -1, 0, 1, 999, 1000, 1001 };
    size_t k;
    for (k = 0; k < sizeof deltas / sizeof deltas[0]; k++) {
        big_t t;
        node_t *x;
        size_t len = (size_t)((long)(COPY_PIPE_AFTER * 1000u) + deltas[k]);
        big_init(&t, 1000);
        add(&t.ms, "edge.bin", XK_FILE, (const char *)t.big, len);
        CHECK(copy_run(&t.src, "edge.bin", &t.dst, "edge.bin", &t.o, &t.pr, t.failed, sizeof t.failed) == 0);
        x = find(&t.md, "edge.bin");
        CHECK(x && x->size == len && memcmp(x->data, t.big, len) == 0);
        CHECK(t.md.gaps == 0 && t.pr.bytes_done == len);
        CHECK(t.ms.open_handles == 0 && t.md.open_handles == 0 && mem_parts(&t.md) == 0);
        big_done(&t);
    }
}

/* Both sides drop twice in one file, far into it: each carries on from its own offset. */
static void t_big_drops(void) {
    big_t t;
    big_init(&t, 1000);
    t.ms.short_reads = 1;
    t.ms.drop_at_read = 40;
    t.ms.drop_at_read2 = 200;
    t.md.drop_at_write = 55;
    t.md.drop_at_write2 = 180;
    CHECK(big_run(&t) == 0);
    CHECK(t.pr.reconnects == 4);
    CHECK(big_same(&t, "big.bin"));
    CHECK(t.pr.bytes_done == BIG_LEN); /* nothing counted twice */
    CHECK(t.md.gaps == 0);
    CHECK(mem_parts(&t.md) == 0 && t.ms.open_handles == 0 && t.md.open_handles == 0);
    big_done(&t);

    /* the source drops and comes back only on the third try */
    big_init(&t, 1000);
    t.ms.drop_at_read = 77;
    t.ms.reconnect_fails = 2;
    CHECK(big_run(&t) == 0 && t.pr.reconnects == 1 && big_same(&t, "big.bin") && t.md.gaps == 0);
    big_done(&t);

    /* a drop at the very read that finds the end of the file */
    big_init(&t, 1000);
    t.ms.drop_at_read = (int)(BIG_LEN / 1000u) + 2;
    CHECK(big_run(&t) == 0 && t.pr.reconnects == 1 && big_same(&t, "big.bin") && t.md.gaps == 0);
    CHECK(t.ms.open_handles == 0 && t.md.open_handles == 0);
    big_done(&t);
}

/* Every way a big copy ends early leaves no part file, no destination and no open handle, and
 * says why. */
static void t_big_failures(void) {
    big_t t;
    /* the source never comes back */
    big_init(&t, 1000);
    t.ms.drop_at_read = 90;
    t.ms.reconnect_fails = -1;
    CHECK(big_run(&t) == XE_DISCONNECTED);
    CHECK(!find(&t.md, "big.bin") && mem_parts(&t.md) == 0);
    CHECK(t.ms.open_handles == 0 && t.md.open_handles == 0);
    CHECK(strcmp(t.failed, "big.bin") == 0);
    big_done(&t);

    /* the source refuses a read (not a dropped connection: no retry) */
    big_init(&t, 1000);
    t.ms.fail_at_read = 120;
    t.ms.fail_code = XE_ACCESS;
    CHECK(big_run(&t) == XE_ACCESS && t.pr.reconnects == 0);
    CHECK(!find(&t.md, "big.bin") && mem_parts(&t.md) == 0);
    CHECK(t.ms.open_handles == 0 && t.md.open_handles == 0);
    big_done(&t);

    /* the destination fills up while the reader is ahead and waiting for room */
    big_init(&t, 1000);
    t.md.fail_at_write = 60;
    t.md.fail_code = XE_NO_SPACE;
    t.md.write_delay_us = 100;
    CHECK(big_run(&t) == XE_NO_SPACE);
    CHECK(!find(&t.md, "big.bin") && mem_parts(&t.md) == 0);
    CHECK(t.ms.open_handles == 0 && t.md.open_handles == 0);
    big_done(&t);

    /* the destination never comes back while the source is slow (the reader is in a read) */
    big_init(&t, 1000);
    t.md.drop_at_write = 30;
    t.md.reconnect_fails = -1;
    t.ms.read_delay_us = 100;
    CHECK(big_run(&t) == XE_DISCONNECTED);
    CHECK(!find(&t.md, "big.bin"));
    CHECK(t.ms.open_handles == 0 && t.md.open_handles == 0);
    big_done(&t);

    /* both give up at once */
    big_init(&t, 1000);
    t.ms.drop_at_read = 50;
    t.ms.reconnect_fails = -1;
    t.md.drop_at_write = 46;
    t.md.reconnect_fails = -1;
    CHECK(big_run(&t) == XE_DISCONNECTED);
    CHECK(!find(&t.md, "big.bin") && t.ms.open_handles == 0 && t.md.open_handles == 0);
    big_done(&t);
}

static void t_big_cancel(void) {
    int side;
    for (side = 0; side < 4; side++) {
        big_t t;
        big_init(&t, 1000);
        if (side == 0) t.ms.cancel_at_read = 100;
        if (side == 1) t.md.cancel_at_write = 100;
        if (side == 2) { /* while the reader waits for room */
            t.md.cancel_at_write = 100;
            t.md.write_delay_us = 100;
        }
        if (side == 3) { /* while the writer waits for bytes */
            t.ms.cancel_at_read = 100;
            t.ms.read_delay_us = 100;
        }
        CHECK(big_run(&t) == XE_CANCELLED);
        CHECK(!find(&t.md, "big.bin") && mem_parts(&t.md) == 0);
        CHECK(t.ms.open_handles == 0 && t.md.open_handles == 0);
        CHECK(t.pr.bytes_done < BIG_LEN);
        big_done(&t);
    }
}

/* The real disk on either side, and a folder of big and small files after one another: each big
 * file gets its reader and gives it back before the next starts. */
static void t_big_local(void) {
    big_t t;
    char d[1024], f[1024];
    uint8_t *back = malloc(BIG_LEN);
    FILE *fp;
    node_t *x;
    int i;
    big_init(&t, 4096);
    add(&t.ms, "Tree", XK_DIR, NULL, 0);
    for (i = 0; i < 4; i++) {
        char name[64];
        snprintf(name, sizeof name, "Tree/big%d.bin", i);
        add(&t.ms, name, XK_FILE, (const char *)t.big + i, BIG_LEN - (size_t)i);
        snprintf(name, sizeof name, "Tree/small%d.txt", i);
        add(&t.ms, name, XK_FILE, "tiny", 4);
    }
    localfs_init(&t.dst);
    lp(d, "bigtree");
    t.ms.short_reads = 1;
    t.ms.drop_at_read = 100;
    CHECK(copy_run(&t.src, "Tree", &t.dst, d, &t.o, &t.pr, t.failed, sizeof t.failed) == 0);
    CHECK(t.pr.files_done == 8 && t.pr.bytes_done == t.pr.bytes_total && t.pr.reconnects == 1);
    for (i = 0; i < 4; i++) {
        size_t n;
        snprintf(f, sizeof f, "%s/big%d.bin", d, i);
        fp = fopen(f, "rb");
        CHECK(fp != NULL);
        if (!fp) continue;
        n = fread(back, 1, BIG_LEN, fp);
        fclose(fp);
        CHECK(n == BIG_LEN - (size_t)i && memcmp(back, t.big + i, n) == 0);
    }
    CHECK(parts_under(g_tmp) == 0 && t.ms.open_handles == 0);

    /* and back up to a share from the disk, the share dropping on the way */
    localfs_init(&t.src);
    t.dst.ops = &k_mem;
    t.dst.impl = &t.md;
    t.md.drop_at_write = 90;
    memset(&t.pr, 0, sizeof t.pr);
    snprintf(f, sizeof f, "%s/big2.bin", d);
    CHECK(copy_run(&t.src, f, &t.dst, "up.bin", &t.o, &t.pr, t.failed, sizeof t.failed) == 0);
    x = find(&t.md, "up.bin");
    CHECK(x && x->size == BIG_LEN - 2 && memcmp(x->data, t.big + 2, x->size) == 0);
    CHECK(t.md.gaps == 0 && t.pr.reconnects == 1 && mem_parts(&t.md) == 0 && t.md.open_handles == 0);
    rm_rf(d);
    free(back);
    big_done(&t);
}

/* One connection on both sides is never shared between two threads: such a copy stays on one. */
static void t_same_side(void) {
    big_t t;
    node_t *x;
    big_init(&t, 1000);
    t.ms.write_delay_us = 20;
    CHECK(copy_run(&t.src, "big.bin", &t.src, "copy.bin", &t.o, &t.pr, t.failed, sizeof t.failed) == 0);
    x = find(&t.ms, "copy.bin");
    CHECK(x && x->size == BIG_LEN && memcmp(x->data, t.big, BIG_LEN) == 0);
    CHECK(g_max_ahead <= 1000);
    big_done(&t);
}

/* ---- a folder of very many files ---- */

static int g_many, g_many_at, g_many_made;
static int n_stat(xfs_t *fs, const char *p, xstat_t *st) {
    memset(st, 0, sizeof *st);
    if (fs->impl) return XE_NOT_FOUND; /* the destination: nothing is there yet */
    st->kind = strchr(p, '/') ? XK_FILE : XK_DIR;
    return 0;
}
static int n_opendir(xfs_t *fs, const char *p, void **d) {
    (void)fs;
    (void)p;
    g_many_at = 0;
    *d = &g_many_at;
    return 0;
}
static int n_readdir(xfs_t *fs, void *d, char *name, size_t cap, xstat_t *st) {
    (void)fs;
    (void)d;
    if (g_many_at >= g_many) return 0;
    snprintf(name, cap, "f%06d", g_many_at++);
    memset(st, 0, sizeof *st);
    st->kind = XK_FILE;
    return 1;
}
static void n_closedir(xfs_t *fs, void *d) {
    (void)fs;
    (void)d;
}
static int n_mkdir(xfs_t *fs, const char *p) {
    (void)fs;
    (void)p;
    return 0;
}
static int n_open_read(xfs_t *fs, const char *p, void **fh) {
    (void)fs;
    (void)p;
    *fh = &g_many;
    return 0;
}
static int n_open_write(xfs_t *fs, const char *p, int resume, void **fh) {
    (void)fs;
    (void)p;
    (void)resume;
    *fh = &g_many;
    return 0;
}
static long long n_pread(xfs_t *fs, void *fh, void *b, size_t n, uint64_t off) {
    (void)fs;
    (void)fh;
    (void)b;
    (void)n;
    (void)off;
    return 0; /* every file is empty */
}
static long long n_pwrite(xfs_t *fs, void *fh, const void *b, size_t n, uint64_t off) {
    (void)fs;
    (void)fh;
    (void)b;
    (void)off;
    return (long long)n;
}
static int n_close(xfs_t *fs, void *fh) {
    (void)fs;
    (void)fh;
    return 0;
}
static int n_rename(xfs_t *fs, const char *a, const char *b, int replace) {
    (void)fs;
    (void)a;
    (void)b;
    (void)replace;
    g_many_made++;
    return 0;
}
static int n_unlink(xfs_t *fs, const char *p) {
    (void)fs;
    (void)p;
    return 0;
}
static const xfs_ops_t k_many = {
    n_stat, n_opendir, n_readdir, n_closedir, n_mkdir, n_open_read, n_open_write, n_pread, n_pwrite, n_close,
    n_rename, n_unlink, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
};

/* A folder holds up to COPY_DIR_ENTRIES_MAX files, not only up to the last doubling below it. */
static void t_many_entries(void) {
    static const int counts[] = { 65536, 65537, (int)COPY_DIR_ENTRIES_MAX, (int)COPY_DIR_ENTRIES_MAX + 1 };
    xfs_t src = { &k_many, NULL }, dst = { &k_many, &g_many };
    size_t k;
    for (k = 0; k < sizeof counts / sizeof counts[0]; k++) {
        copy_progress_t pr;
        copy_opts_t o = {0};
        char failed[256];
        int rc;
        o.sleep_s = no_sleep;
        o.no_pipe = g_no_pipe;
        g_many = counts[k];
        g_many_made = 0;
        memset(&pr, 0, sizeof pr);
        rc = copy_run(&src, "Many", &dst, "Many", &o, &pr, failed, sizeof failed);
        if (counts[k] <= (int)COPY_DIR_ENTRIES_MAX) {
            CHECK(rc == 0);
            CHECK(g_many_made == counts[k] && pr.files_done == (uint32_t)counts[k]);
        } else {
            CHECK(rc == XE_NOMEM && g_many_made == 0);
        }
    }
}

/* A cut-off copy's part file on the source is left where it is: it never takes the place of the
 * file it stood beside (it came first in the listing, was copied, and was then written over and
 * renamed away by that file's own copy: two files "done", one there). */
static void t_part_on_source(void) {
    xfs_t src, dst;
    mem_t ms, md;
    copy_progress_t pr;
    copy_opts_t o = {0};
    char failed[256];
    node_t *x;
    mem_init(&src, &ms);
    mem_init(&dst, &md);
    add(&ms, "Dir", XK_DIR, NULL, 0);
    add(&ms, "Dir/a" SMBP_PART_SUFFIX, XK_FILE, "half", 4); /* listed before "a" */
    add(&ms, "Dir/a", XK_FILE, "whole file", 10);
    add(&ms, "Dir/b" SMBP_PART_SUFFIX, XK_FILE, "orphan", 6);
    o.sleep_s = no_sleep;
    o.no_pipe = g_no_pipe;
    memset(&pr, 0, sizeof pr);
    CHECK(copy_run(&src, "Dir", &dst, "Dir", &o, &pr, failed, sizeof failed) == 0);
    x = find(&md, "Dir/a");
    CHECK(x && x->size == 10 && memcmp(x->data, "whole file", 10) == 0);
    CHECK(mem_parts(&md) == 0);
    /* said, not silent: one file copied, two left out (so a move keeps the source) */
    CHECK(pr.files_total == 1 && pr.files_done == 1 && pr.skipped == 2);
    mem_free(&ms);
    mem_free(&md);
}

/* ---- the window (#1017) ---- */

/* A big file through the window: answers out of order, short ones asked again, never more in
 * flight than the ring holds, and the bytes written whole, in order, once. */
static void t_window_order(void) {
    static const size_t chunks[] = { 1000, 1, 4096 };
    size_t k;
    for (k = 0; k < sizeof chunks / sizeof chunks[0]; k++) {
        int slow;
        for (slow = 0; slow < 3; slow++) {
            static big_t t; /* static: two in-memory shares are too big for the stack once inlined */
            if (chunks[k] == 1 && slow) continue;
            big_init(&t, chunks[k]);
            t.ms.short_reads = 1;
            if (slow == 1) t.md.write_delay_us = 100;
            if (slow == 2) t.ms.read_delay_us = 100;
            CHECK(big_run(&t) == 0);
            CHECK(big_same(&t, "big.bin") && t.md.gaps == 0);
            CHECK(t.pr.bytes_done == BIG_LEN && g_read_bytes == BIG_LEN && g_written_bytes == BIG_LEN);
            CHECK(t.ms.starts > 0 && t.ms.ooo > 0); /* it really was the window, out of order */
            CHECK(t.ms.max_np > 1 && t.ms.max_np <= (int)COPY_WIN_BLOCKS);
            CHECK(t.ms.misuse == 0 && t.ms.np == 0);
            CHECK(g_max_ahead <= (uint64_t)COPY_WIN_BLOCKS * chunks[k]);
            CHECK(t.ms.open_handles == 0 && t.md.open_handles == 0 && mem_parts(&t.md) == 0);
            CHECK(t.ms.closes_nowait == 1);
            big_done(&t);
        }
    }
}

/* A server that grants few credits: never more reads queued than it allows ("not now" waits for
 * an answer), and the copy still whole. */
static void t_window_credits(void) {
    int cr;
    for (cr = 1; cr <= 3; cr++) {
        static big_t t;
        big_init(&t, 1000);
        t.ms.credits = cr;
        t.ms.short_reads = 1;
        CHECK(big_run(&t) == 0);
        CHECK(big_same(&t, "big.bin") && t.md.gaps == 0);
        CHECK(t.ms.max_np <= cr && t.ms.busy > 0);
        CHECK(t.ms.open_handles == 0 && t.md.open_handles == 0);
        big_done(&t);
    }
}

/* Failures with other reads in flight: a timeout (not a drop) is waited out, the share
 * reconnected and the file finished; a drop fails every queued read at once and is one reconnect;
 * a refused read_start fails the copy cleanly. */
static void t_window_errors(void) {
    static big_t t;
    big_init(&t, 1000);
    t.ms.fail_at_read = 150;
    t.ms.fail_code = XE_TIMEOUT;
    CHECK(big_run(&t) == 0);
    CHECK(t.pr.reconnects == 1 && big_same(&t, "big.bin") && t.md.gaps == 0);
    CHECK(t.pr.bytes_done == BIG_LEN);
    CHECK(t.ms.open_handles == 0 && t.md.open_handles == 0 && mem_parts(&t.md) == 0);
    big_done(&t);

    /* a drop with reads queued: all of them fail at once, one reconnect, the rest asked again */
    big_init(&t, 1000);
    t.ms.drop_at_read = 60;
    CHECK(big_run(&t) == 0);
    CHECK(t.pr.reconnects == 1 && big_same(&t, "big.bin") && t.md.gaps == 0);
    CHECK(t.pr.bytes_done == BIG_LEN);
    CHECK(t.ms.open_handles == 0 && t.md.open_handles == 0);
    big_done(&t);

    big_init(&t, 1000);
    t.ms.start_fail_at = 50;
    t.ms.fail_code = XE_NOMEM;
    CHECK(big_run(&t) == XE_NOMEM);
    CHECK(!find(&t.md, "big.bin") && mem_parts(&t.md) == 0);
    CHECK(t.ms.open_handles == 0 && t.md.open_handles == 0 && t.ms.np == 0);
    CHECK(strcmp(t.failed, "big.bin") == 0);
    big_done(&t);

    /* the source drops mid-file and never comes back, while the writer is slow */
    big_init(&t, 1000);
    t.ms.drop_at_read = 100;
    t.ms.reconnect_fails = -1;
    t.md.write_delay_us = 50;
    CHECK(big_run(&t) == XE_DISCONNECTED);
    CHECK(!find(&t.md, "big.bin") && mem_parts(&t.md) == 0);
    CHECK(t.ms.open_handles == 0 && t.md.open_handles == 0);
    big_done(&t);
}

/* The size a listing gives only picks the way: the copy ends where the file does. */
static void t_window_sizes(void) {
    static const size_t lens[] = { 999, 1000, 1001, 7999, 8000, 8001, 16000 };
    static big_t t;
    node_t *x;
    size_t k;
    /* said far bigger than it is: a window on 3 bytes, and on an empty file */
    big_init(&t, 1000);
    t.ms.size_lie = 100000;
    add(&t.ms, "three", XK_FILE, "abc", 3);
    add(&t.ms, "none", XK_FILE, "", 0);
    CHECK(copy_run(&t.src, "three", &t.dst, "three", &t.o, &t.pr, t.failed, sizeof t.failed) == 0);
    x = find(&t.md, "three");
    CHECK(x && x->size == 3 && memcmp(x->data, "abc", 3) == 0);
    CHECK(t.ms.starts > 0);
    memset(&t.pr, 0, sizeof t.pr);
    CHECK(copy_run(&t.src, "none", &t.dst, "none", &t.o, &t.pr, t.failed, sizeof t.failed) == 0);
    x = find(&t.md, "none");
    CHECK(x && x->size == 0);
    CHECK(t.ms.open_handles == 0 && t.md.open_handles == 0 && mem_parts(&t.md) == 0);
    big_done(&t);
    /* said smaller than one block: no window, the whole file all the same */
    big_init(&t, 1000);
    t.ms.size_lie = -(int64_t)(BIG_LEN - 10);
    CHECK(big_run(&t) == 0 && big_same(&t, "big.bin"));
    CHECK(t.ms.starts == 0);
    big_done(&t);
    /* lengths around a block and around the ring */
    for (k = 0; k < sizeof lens / sizeof lens[0]; k++) {
        big_init(&t, 1000);
        t.ms.short_reads = 1;
        add(&t.ms, "edge.bin", XK_FILE, (const char *)t.big, lens[k]);
        CHECK(copy_run(&t.src, "edge.bin", &t.dst, "edge.bin", &t.o, &t.pr, t.failed, sizeof t.failed) == 0);
        x = find(&t.md, "edge.bin");
        CHECK(x && x->size == lens[k] && memcmp(x->data, t.big, lens[k]) == 0);
        CHECK(t.md.gaps == 0 && t.pr.bytes_done == lens[k]);
        CHECK(t.ms.open_handles == 0 && t.md.open_handles == 0 && mem_parts(&t.md) == 0);
        big_done(&t);
    }
}

/* Blocks smaller than a chunk: those side by side in the ring go to the disk in one write. */
static void t_window_runs(void) {
    static big_t t;
    int blocks = (int)((BIG_LEN + 999) / 1000);
    big_init(&t, 4096);
    t.ms.win_bs = 1000;
    t.md.write_delay_us = 30; /* blocks pile up while a write is on its way */
    CHECK(big_run(&t) == 0 && big_same(&t, "big.bin") && t.md.gaps == 0);
    CHECK(t.md.writes < blocks);
    CHECK(g_max_ahead <= (uint64_t)COPY_WIN_BLOCKS * 1000u);
    big_done(&t);
}

/* The Minion's WebDAV concurrency selector reaches the copy as a runtime window size: the six
 * offered values each hold exactly that many reads in flight, zero keeps the old default, and a
 * direct caller's oversized value is clamped to COPY_WIN_MAX. */
static void t_window_slots(void) {
    static const struct {
        unsigned requested, slots;
    } cases[] = {
        { 0, COPY_WIN_BLOCKS }, { 4, 4 }, { 6, 6 }, { 8, 8 },
        { 12, 12 }, { 14, 14 }, { 16, 16 }, { 17, COPY_WIN_MAX },
    };
    size_t i;

    CHECK(copy_window_slots(0) == COPY_WIN_BLOCKS);
    CHECK(copy_window_slots(1) == 1 && copy_window_slots(17) == COPY_WIN_MAX);
    CHECK(copy_window_slots(0xffffffffu) == COPY_WIN_MAX);
    for (i = 0; i < sizeof cases / sizeof cases[0]; i++) {
        static big_t t;
        unsigned slots = cases[i].slots;
        big_init(&t, 1000);
        t.o.window_blocks = cases[i].requested;
        t.ms.short_reads = 1;
        CHECK(big_run(&t) == 0);
        CHECK(big_same(&t, "big.bin") && t.md.gaps == 0);
        CHECK(t.pr.bytes_done == BIG_LEN && g_read_bytes == BIG_LEN && g_written_bytes == BIG_LEN);
        CHECK(t.ms.starts > 0 && t.ms.ooo > 0 && t.ms.max_np == (int)slots);
        CHECK(g_max_ahead <= (uint64_t)slots * 1000u);
        CHECK(t.ms.misuse == 0 && t.ms.np == 0);
        CHECK(t.ms.open_handles == 0 && t.md.open_handles == 0 && mem_parts(&t.md) == 0);
        CHECK(t.ms.closes_nowait == 1 && t.pr.files_done == 1);
        big_done(&t);
    }
}

/* no_window: one read at a time on a second thread. no_pipe (Minion's setting off): no window, no
 * thread, and the source closed the way it always was. */
static void t_window_off(void) {
    static big_t t;
    big_init(&t, 1000);
    t.o.window_blocks = 16;
    t.o.no_window = 1;
    CHECK(copy_run(&t.src, "big.bin", &t.dst, "big.bin", &t.o, &t.pr, t.failed, sizeof t.failed) == 0);
    CHECK(big_same(&t, "big.bin") && t.ms.starts == 0 && t.ms.closes_nowait == 1);
    big_done(&t);
    big_init(&t, 1000);
    t.o.window_blocks = 16;
    t.o.no_pipe = 1;
    CHECK(copy_run(&t.src, "big.bin", &t.dst, "big.bin", &t.o, &t.pr, t.failed, sizeof t.failed) == 0);
    CHECK(big_same(&t, "big.bin") && t.ms.starts == 0 && t.ms.closes_nowait == 0 && g_readers == 0);
    big_done(&t);
}

/* A server that cannot read from the middle (no Range, no REST) behind a source that offers a
 * window: the window's first read past 0 is refused, and the file is copied again from its start
 * one read after another, as are the copy's later files (#1073). */
static void t_window_no_seek(void) {
    big_t t;
    big_init(&t, 1000);
    t.ms.no_seek = 1;
    CHECK(big_run(&t) == 0);
    CHECK(big_same(&t, "big.bin") && t.md.gaps == 0 && t.pr.bytes_done == BIG_LEN);
    CHECK(t.ms.seek_refused > 0);
    CHECK(t.ms.open_handles == 0 && t.md.open_handles == 0 && mem_parts(&t.md) == 0 && t.ms.np == 0);
    big_done(&t);
}

static void t_window(void) {
    if (!g_window) return; /* the other passes' shares have no window */
    t_window_no_seek();
    t_window_order();
    t_window_credits();
    t_window_errors();
    t_window_sizes();
    t_window_runs();
    t_window_slots();
    t_window_off();
}

static void run_all(void) {
    t_download_file();
    t_download_tree();
    t_drop_and_resume();
    t_cancel();
    t_no_space();
    t_upload();
    t_upload_restart();
    t_depth();
    t_long_name();
    t_big_order_and_bound();
    t_big_boundaries();
    t_big_drops();
    t_big_failures();
    t_big_cancel();
    t_big_local();
    t_same_side();
    t_many_entries();
    t_part_on_source();
    t_window();
}

int main(void) {
    int mode;
    snprintf(g_tmp, sizeof g_tmp, "/tmp/ps5upload-smbd-copy-%d", (int)getpid());
    rm_rf(g_tmp);
    mkdir(g_tmp, 0777);
    for (mode = 0; mode < 3; mode++) {
        g_window = mode == 0;
        g_no_pipe = mode == 2;
        run_all();
    }
    rm_rf(g_tmp);
    if (g_fail) {
        fprintf(stderr, "%d check(s) failed\n", g_fail);
        return 1;
    }
    printf("smbd copy self-test: ok\n");
    return 0;
}
