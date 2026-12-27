/* JOB_OP_APP_DUMP: what of a dump has arrived whole, so that one that was cut off goes on (see
 * include/app_dump.h, "Going on", and app_dump_int.h).
 *
 * A file of AD_JN_SMALL bytes or more counts as whole when the journal in the dump's folder names it.
 * It is named only after its data and then the journal itself were written to the drive (fsync), in
 * batches: a batch ends with a checksum over everything before it, and lines behind the last good
 * checksum are not read. The files of the last batch are looked at again, because a drive can lose
 * what it had only in its own cache when the power goes. Smaller files are not in the journal (a game
 * can have 100,000 of them, and an fsync each would cost more than copying them): they are compared
 * with the game's own, byte for byte.
 *
 * Copyright (C) 2026 PhantomPtr. Part of a port of ps5-app-dumper (EchoStretch, slopmaster33),
 * GPLv3-or-later; see app_dump_core.c. */
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <unistd.h>

#include "app_dump.h"
#include "app_dump_int.h"

#define JN_FORMAT 1
#define JN_TEXT_MAX (64u * 1024u * 1024u)
#define JN_BATCH_FILES 256
/* How much of the end of a big file is compared when it is looked at again. */
#define JN_LOOK_BYTES (64ull * 1024 * 1024)

uint64_t ad_jn_small = 1024 * 1024;
uint64_t ad_jn_batch_bytes = 256ull * 1024 * 1024;
int (*ad_fsync)(int fd) = fsync;

uint64_t ad_hash(uint64_t h, const void *data, size_t n) {
    const uint8_t *p = data;
    while (n--) h = (h ^ *p++) * 0x100000001b3ull; /* FNV-1a */
    return h;
}

/* A file named by the journal. */
typedef struct {
    const char *rel; /* its path in the dump, in jn_text_t.text */
    uint64_t size;
    uint8_t sec, look; /* look: not to be believed before its end was compared */
} ent_t;

typedef struct {
    char *text;
    ent_t *e;
    size_t n, cap;
    uint64_t job, sec;
    ad_base_t *base;
} jn_text_t;

static struct {
    int open, fd; /* fd -1: nothing more is written down */
    int going_on, decrypt;
    uint8_t sec;
    char out[APP_DUMP_PATH_MAX];
    size_t out_len;
    uint64_t chain; /* the checksum so far */
    jn_text_t t;
    uint32_t *slot; /* hash table over t.e: the index + 1 */
    size_t nslot;
    struct {
        char *rel;
        uint64_t size;
        uint8_t sec;
    } pend[JN_BATCH_FILES]; /* arrived, not written down yet */
    unsigned npend;
    uint64_t pend_bytes;
} J = {.fd = -1};

static int jn_path(char *out, size_t cap, const char *dir, const char *name) {
    int n = snprintf(out, cap, "%s/%s", dir, name);
    if (n < 0 || (size_t)n >= cap) {
        errno = ENAMETOOLONG;
        return -1;
    }
    return 0;
}

/* ---- reading ---- */

static void text_free(jn_text_t *t) {
    free(t->text);
    free(t->e);
    free(t->base);
    memset(t, 0, sizeof *t);
}

static int ent_add(jn_text_t *t, const char *rel, uint64_t size, unsigned sec, int look) {
    if (t->n == t->cap) {
        size_t cap = t->cap ? t->cap * 2 : 256;
        ent_t *e = realloc(t->e, cap * sizeof *e);
        if (!e) return -1;
        t->e = e;
        t->cap = cap;
    }
    t->e[t->n++] = (ent_t){rel, size, (uint8_t)sec, (uint8_t)look};
    return 0;
}

/* One line (NUL-terminated). 0, or -1: not one of ours, so nothing in this journal is believed. */
static int text_line(jn_text_t *t, char *s) {
    unsigned v, sec;
    uint64_t a;
    int at = 0;
    ad_base_t *b = t->base;
    switch (s[0]) {
    case 'H': return sscanf(s, "H %u %" SCNx64 " %" SCNx64, &v, &t->job, &t->sec) == 3 && v == JN_FORMAT ? 0 : -1;
    case 'B':
        return sscanf(s, "B %" SCNu64 " %" SCNu64 " %" SCNu64 " %" SCNu64 " %" SCNu64 " %" SCNu64 " %d", &b->files,
                      &b->bytes, &b->decrypted, &b->decrypt_failed, &b->late, &b->late_bytes, &b->skipped) == 7
                   ? 0
                   : -1;
    case 'D':
        if (b->ndone >= APP_DUMP_MAX_DLC || sscanf(s, "D %" SCNx64 " %n", &a, &at) != 1 || at == 0 ||
            strlen(s + at) >= sizeof b->done[0])
            return -1;
        b->done_fp[b->ndone] = a;
        memcpy(b->done[b->ndone++], s + at, strlen(s + at) + 1);
        return 0;
    case 'F':
    case 'L':
        if (sscanf(s + 1, " %u %" SCNu64 "%n", &sec, &a, &at) != 2 || sec > 1 || s[1 + at] != ' ' ||
            !ad_safe_relpath(s + 1 + at + 1))
            return -1;
        return ent_add(t, s + 1 + at + 1, a, sec, s[0] == 'L');
    default: return -1;
    }
}

/* The journal `name` in `dir`: 1 read, 0 none (or none that can be believed). */
static int text_read_one(const char *dir, const char *name, jn_text_t *t) {
    char path[APP_DUMP_PATH_MAX + 64], *p, *nl, *text;
    struct stat st;
    uint64_t chain = AD_HASH_START, sum;
    size_t good_n = 0, last_n = 0, i;
    int fd, headed = 0;
    memset(t, 0, sizeof *t);
    if (jn_path(path, sizeof path, dir, name) != 0) return 0;
    if ((fd = open(path, O_RDONLY | O_NOFOLLOW)) < 0) return 0;
    if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || st.st_size <= 0 || (uint64_t)st.st_size > JN_TEXT_MAX ||
        !(t->text = malloc((size_t)st.st_size + 1)) || !(t->base = calloc(1, sizeof *t->base)) ||
        ad_pread_all(fd, t->text, (size_t)st.st_size, 0) != 0) {
        close(fd);
        text_free(t);
        return 0;
    }
    close(fd);
    text = t->text;
    text[st.st_size] = '\0';
    for (p = text; (nl = memchr(p, '\n', (size_t)(text + st.st_size - p))) != NULL; p = nl + 1) {
        uint64_t next = ad_hash(chain, p, (size_t)(nl - p) + 1);
        *nl = '\0';
        if (p[0] == 'S') {
            if (sscanf(p, "S %" SCNx64, &sum) != 1 || sum != chain) break;
            last_n = good_n;
            good_n = t->n;
            headed = 1;
        } else if ((p == text) != (p[0] == 'H') || text_line(t, p) != 0) {
            break;
        }
        chain = next;
    }
    if (!headed) {
        text_free(t);
        return 0;
    }
    t->n = good_n;
    for (i = last_n; i < good_n; i++) t->e[i].look = 1;
    return 1;
}

/* The journal of the dump in `dir`. exFAT takes the old file away before the new one has its name, so
 * the PS5 can have switched off with only the new one there, whole and under its first name. */
static int text_read(const char *dir, jn_text_t *t) {
    return text_read_one(dir, AD_JOURNAL, t) || text_read_one(dir, AD_JOURNAL_NEW, t);
}

int ad_jn_is(const char *dir, uint64_t job, uint64_t sec, ad_base_t *base) {
    jn_text_t t;
    int ok = text_read(dir, &t) && t.job == job && t.sec == sec;
    if (ok && base) *base = *t.base;
    text_free(&t);
    return ok;
}

/* ---- the table of what is there ---- */

static size_t slot_of(uint8_t sec, const char *rel) {
    uint64_t h = ad_hash(ad_hash(AD_HASH_START, &sec, 1), rel, strlen(rel));
    return (size_t)(h ^ h >> 32) & (J.nslot - 1);
}

static ent_t *ent_find(uint8_t sec, const char *rel) {
    size_t i;
    if (!J.slot) return NULL;
    for (i = slot_of(sec, rel); J.slot[i]; i = (i + 1) & (J.nslot - 1)) {
        ent_t *e = &J.t.e[J.slot[i] - 1];
        if (e->sec == sec && !strcmp(e->rel, rel)) return e;
    }
    return NULL;
}

/* A file that is in the dump with this size. */
static int there(const char *path, uint64_t size) {
    struct stat st;
    return lstat(path, &st) == 0 && S_ISREG(st.st_mode) && (uint64_t)st.st_size == size;
}

/* Keeps the entries whose file is in the dump with its size. -1 out of memory. *dropped: some went. */
static int table_make(int *dropped) {
    jn_text_t *t = &J.t;
    size_t i, n = 0;
    for (J.nslot = 16; J.nslot < t->n * 2; J.nslot *= 2) {
    }
    if (!(J.slot = calloc(J.nslot, sizeof *J.slot))) return -1;
    for (i = 0; i < t->n; i++) {
        char path[APP_DUMP_PATH_MAX + 64];
        ent_t e = t->e[i], *had;
        size_t k;
        if (jn_path(path, sizeof path, J.out, e.rel) != 0 || !there(path, e.size)) {
            *dropped = 1;
            continue;
        }
        if ((had = ent_find(e.sec, e.rel)) != NULL) { /* written down again: the later line counts */
            *had = e;
            continue;
        }
        t->e[n++] = e;
        for (k = slot_of(e.sec, e.rel); J.slot[k]; k = (k + 1) & (J.nslot - 1)) {
        }
        J.slot[k] = (uint32_t)n;
    }
    t->n = n;
    return 0;
}

/* ---- writing ---- */

typedef struct {
    char *p;
    size_t n, cap;
    int bad;
} str_t;

static void put(str_t *s, const char *text, size_t n) {
    if (s->bad) return;
    if (s->cap - s->n < n) {
        size_t cap = s->cap ? s->cap * 2 : 16384;
        char *p;
        while (cap - s->n < n) cap *= 2;
        if (!(p = realloc(s->p, cap))) {
            s->bad = 1;
            return;
        }
        s->p = p;
        s->cap = cap;
    }
    memcpy(s->p + s->n, text, n);
    s->n += n;
}

static void put_file(str_t *s, char kind, uint8_t sec, uint64_t size, const char *rel) {
    char head[48];
    int n = snprintf(head, sizeof head, "%c %u %" PRIu64 " ", kind, (unsigned)sec, size);
    put(s, head, (size_t)n);
    put(s, rel, strlen(rel));
    put(s, "\n", 1);
}

/* The end of a batch: `s`, whose text from `from` on is not in the checksum yet, gets its line. */
static uint64_t put_sum(str_t *s, size_t from, uint64_t chain) {
    char line[32];
    int n;
    if (s->bad) return chain;
    chain = ad_hash(chain, s->p + from, s->n - from);
    n = snprintf(line, sizeof line, "S %016" PRIx64 "\n", chain);
    put(s, line, (size_t)n);
    return ad_hash(chain, line, (size_t)n);
}

static void pend_drop(void) {
    unsigned i;
    for (i = 0; i < J.npend; i++) free(J.pend[i].rel);
    J.npend = 0;
    J.pend_bytes = 0;
}

static void stop_writing(void) {
    if (J.fd >= 0) close(J.fd);
    J.fd = -1;
    pend_drop();
}

int ad_jn_flush(void) {
    str_t s = {0};
    unsigned i;
    if (J.fd < 0 || !J.npend) return 0;
    for (i = 0; i < J.npend; i++) {
        char path[APP_DUMP_PATH_MAX + 64];
        int fd, rc, e;
        if (jn_path(path, sizeof path, J.out, J.pend[i].rel) != 0 || (fd = open(path, O_RDONLY | O_NOFOLLOW)) < 0)
            continue;
        rc = ad_fsync(fd);
        e = errno;
        close(fd);
        if (rc == 0) {
            put_file(&s, 'F', J.pend[i].sec, J.pend[i].size, J.pend[i].rel);
        } else if (e == EIO || e == ENOSPC) {
            /* The drive did not take what was copied: that file is not whole. */
            free(s.p);
            stop_writing();
            errno = e;
            return -1;
        } /* else a drive that cannot be asked: the file is not written down */
    }
    pend_drop();
    if (s.n) J.chain = put_sum(&s, 0, J.chain);
    /* What cannot be written down is copied again the next time, nothing worse. */
    if (s.bad || (s.n && (ad_write_all(J.fd, s.p, s.n) != 0 || ad_fsync(J.fd) != 0))) {
        fprintf(stderr, "app_dump: could not write %s/%s: %s\n", J.out, AD_JOURNAL, strerror(errno));
        stop_writing();
    }
    free(s.p);
    return 0;
}

/* A new journal with what is known now, in place of the old one. */
static int journal_start(uint64_t job, uint64_t sec, const ad_base_t *b) {
    char path[APP_DUMP_PATH_MAX + 64], part[APP_DUMP_PATH_MAX + 64], line[256];
    str_t s = {0};
    unsigned k;
    size_t i, from;
    int n, ok;
    if (jn_path(path, sizeof path, J.out, AD_JOURNAL) != 0 || jn_path(part, sizeof part, J.out, AD_JOURNAL_NEW) != 0)
        return -1;
    n = snprintf(line, sizeof line, "H %d %" PRIx64 " %" PRIx64 "\n", JN_FORMAT, job, sec);
    put(&s, line, (size_t)n);
    n = snprintf(line, sizeof line,
                 "B %" PRIu64 " %" PRIu64 " %" PRIu64 " %" PRIu64 " %" PRIu64 " %" PRIu64 " %d\n", b->files, b->bytes,
                 b->decrypted, b->decrypt_failed, b->late, b->late_bytes, b->skipped);
    put(&s, line, (size_t)n);
    for (k = 0; k < b->ndone; k++) {
        n = snprintf(line, sizeof line, "D %" PRIx64 " %s\n", b->done_fp[k], b->done[k]);
        put(&s, line, (size_t)n);
    }
    for (i = 0; i < J.t.n; i++) put_file(&s, J.t.e[i].look ? 'L' : 'F', J.t.e[i].sec, J.t.e[i].size, J.t.e[i].rel);
    J.chain = put_sum(&s, 0, AD_HASH_START);
    /* An empty batch behind it: these files have been on the drive since the last time. */
    from = s.n;
    J.chain = put_sum(&s, from, J.chain);
    ok = !s.bad && (J.fd = open(part, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, 0644)) >= 0 &&
         ad_write_all(J.fd, s.p, s.n) == 0 && ad_fsync(J.fd) == 0 && rename(part, path) == 0;
    free(s.p);
    if (ok) return 0;
    fprintf(stderr, "app_dump: could not write %s: %s\n", part, strerror(errno));
    stop_writing();
    (void)unlink(part);
    return -1;
}

void ad_jn_open(const char *dir, uint64_t job, uint64_t sec, const ad_base_t *base, int go_on, int decrypt,
                uint64_t *files, uint64_t *bytes) {
    char path[APP_DUMP_PATH_MAX + 64];
    int dropped = 0;
    size_t i;
    *files = *bytes = 0;
    if (strlen(dir) >= sizeof J.out) return;
    J.open = 1;
    J.fd = -1;
    J.sec = 0;
    J.decrypt = decrypt;
    J.out_len = strlen(dir);
    memcpy(J.out, dir, J.out_len + 1);
    J.going_on = go_on;
    if (go_on && (!text_read(dir, &J.t) || table_make(&dropped) != 0)) {
        text_free(&J.t);
        free(J.slot);
        J.slot = NULL;
        dropped = 1;
    }
    for (i = 0; i < J.t.n; i++) {
        if (J.t.e[i].look) continue; /* counted once it was looked at */
        ++*files;
        *bytes += J.t.e[i].size;
    }
    /* The old one may stay when there can be no new one, unless it names files that are not whole. */
    if (journal_start(job, sec, base) != 0 && dropped && jn_path(path, sizeof path, dir, AD_JOURNAL) == 0)
        (void)unlink(path);
}

void ad_jn_section(int sec) {
    if (J.open) J.sec = (uint8_t)sec;
}

int ad_jn_close(void) {
    int rc = ad_jn_flush(), e = errno;
    stop_writing();
    text_free(&J.t);
    free(J.slot);
    J.slot = NULL;
    J.open = J.going_on = 0;
    errno = e;
    return rc;
}

/* ---- one file ---- */

/* `dst`'s path in the dump, or NULL when it is not one that is ever kept: sce_sys is made of several
 * sources, one over the other, and is always made again. */
static const char *rel_of(const char *dst) {
    const char *rel;
    if (!J.open || strncmp(dst, J.out, J.out_len) != 0 || dst[J.out_len] != '/') return NULL;
    rel = dst + J.out_len + 1;
    return !strncasecmp(rel, "sce_sys/", 8) || strchr(rel, '\n') ? NULL : rel;
}

/* Whether `dst` holds the `size` bytes of in_fd at `off`, compared from `from` on. */
static int same_bytes(const char *dst, int in_fd, uint64_t off, uint64_t size, uint64_t from) {
    const size_t half = AD_BUF_SIZE / 2;
    uint8_t *buf = ad_buf();
    int fd, same = 1;
    if (!buf || (fd = open(dst, O_RDONLY | O_NOFOLLOW)) < 0) return 0;
    while (same && from < size) {
        size_t n = size - from > half ? half : (size_t)(size - from);
        same = ad_pread_all(fd, buf, n, (off_t)from) == 0 &&
               ad_pread_all(in_fd, buf + half, n, (off_t)(off + from)) == 0 && memcmp(buf, buf + half, n) == 0;
        from += n;
    }
    close(fd);
    return same;
}

int ad_have(const char *dst, int in_fd, uint64_t off, uint64_t size) {
    const char *rel = rel_of(dst);
    ent_t *own, *over;
    if (!rel || !J.going_on) return AD_HAVE_NOT;
    own = ent_find(J.sec, rel);
    /* The game's own file under one of its update's that is there: that one stays, this one would only
     * be written over again. */
    if (J.sec == 0 && (over = ent_find(1, rel)) != NULL) {
        if (!over->look) return own && !own->look ? AD_HAVE_COUNTED : AD_HAVE;
        over->rel = ""; /* it may be written over now */
    }
    /* Looked at again: on exFAT the game's `data/x` was written over its update's `Data/x`. */
    if (own && !own->look) return own->size == size && there(dst, size) ? AD_HAVE_COUNTED : AD_HAVE_NOT;
    if (!own && size >= ad_jn_small) return AD_HAVE_NOT;
    if (!there(dst, size)) return AD_HAVE_NOT;
    if (!same_bytes(dst, in_fd, off, size, own && size > JN_LOOK_BYTES ? size - JN_LOOK_BYTES : 0)) return AD_HAVE_NOT;
    return own && ad_arrived(dst, in_fd, off, size) != 0 ? AD_HAVE_NOT : AD_HAVE;
}

int ad_arrived(const char *dst, int in_fd, uint64_t off, uint64_t size) {
    const char *rel = rel_of(dst);
    uint8_t m[4];
    uint32_t magic;
    if (!rel || J.fd < 0 || size < ad_jn_small) return 0;
    /* An executable is written over when it is decrypted: that starts from the copy every time. An
     * update's file of such a name could be written over by the game's own, decrypted. */
    if (J.decrypt && ad_is_self_name(rel)) {
        if (J.sec) return 0;
        if (ad_pread_all(in_fd, m, sizeof m, (off_t)off) != 0) return 0;
        memcpy(&magic, m, sizeof magic);
        if (magic == AD_SELF_ORBIS_MAGIC || magic == AD_SELF_PROSPERO_MAGIC) return 0;
    }
    if (!(J.pend[J.npend].rel = strdup(rel))) return 0;
    J.pend[J.npend].size = size;
    J.pend[J.npend++].sec = J.sec;
    J.pend_bytes += size;
    return J.npend == JN_BATCH_FILES || J.pend_bytes >= ad_jn_batch_bytes ? ad_jn_flush() : 0;
}
