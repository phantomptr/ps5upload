/* "Download to PS5" resume records. See dl_resume.h.
 *
 * Format, one field per line, in this order:
 *   ps5upload-dl 1
 *   path <destination>
 *   url <link>
 *   total <bytes>
 *   chunk <bytes>
 *   etag <value or empty>
 *   lm <value or empty>
 *   done <n_chunks bits as hex, two digits per byte> */

#include "dl_resume.h"

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static const char MAGIC[] = "ps5upload-dl 1";

enum { TEXT_CAP = 64 + DL_RESUME_PATH_MAX + HTTP_DL_URL_CAP + 2 * HTTP_DL_TAG_CAP + HTTP_DL_CHUNKS_MAX / 4 + 128 };

static int printable(const char *s) {
    for (; *s; s++)
        if ((unsigned char)*s < 0x20 || (unsigned char)*s == 0x7f) return 0;
    return 1;
}

static int valid(const dl_resume_rec *r) {
    if (r->path[0] != '/' || !r->url[0] || !r->total || !r->chunk || !r->n_chunks) return 0;
    if (r->n_chunks > HTTP_DL_CHUNKS_MAX || (r->total + r->chunk - 1) / r->chunk != r->n_chunks) return 0;
    if (!r->etag[0] && !r->last_modified[0]) return 0;
    return printable(r->path) && printable(r->url) && printable(r->etag) && printable(r->last_modified);
}

size_t dl_resume_format(const dl_resume_rec *r, char *buf, size_t cap) {
    static const char hex[] = "0123456789abcdef";
    if (!valid(r)) return 0;
    int n = snprintf(buf, cap, "%s\npath %s\nurl %s\ntotal %llu\nchunk %llu\netag %s\nlm %s\ndone ", MAGIC,
                     r->path, r->url, (unsigned long long)r->total, (unsigned long long)r->chunk, r->etag,
                     r->last_modified);
    if (n < 0 || (size_t)n >= cap) return 0;
    size_t used = (size_t)n, bytes = (r->n_chunks + 7) / 8;
    if (used + bytes * 2 + 2 > cap) return 0;
    for (size_t i = 0; i < bytes; i++) {
        buf[used++] = hex[r->done[i] >> 4];
        buf[used++] = hex[r->done[i] & 15];
    }
    buf[used++] = '\n';
    buf[used] = '\0';
    return used;
}

/* The next line's value after "<key> ", copied into out (cap bytes). 0 or -1. */
static int field(const char **p, const char *end, const char *key, char *out, size_t cap) {
    size_t kl = strlen(key);
    const char *nl = memchr(*p, '\n', (size_t)(end - *p));
    if (!nl || (size_t)(nl - *p) < kl + 1 || memcmp(*p, key, kl) != 0 || (*p)[kl] != ' ') return -1;
    size_t vl = (size_t)(nl - *p) - kl - 1;
    if (vl >= cap) return -1;
    memcpy(out, *p + kl + 1, vl);
    out[vl] = '\0';
    if (memchr(out, '\0', vl)) return -1;
    *p = nl + 1;
    return 0;
}

static int number(const char *s, uint64_t *v) {
    uint64_t n = 0;
    if (!*s || strlen(s) > 20) return -1;
    for (; *s; s++) {
        if (*s < '0' || *s > '9') return -1;
        if (n > (UINT64_MAX - (uint64_t)(*s - '0')) / 10) return -1;
        n = n * 10 + (uint64_t)(*s - '0');
    }
    *v = n;
    return 0;
}

static int hexval(int c) {
    return c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : -1;
}

int dl_resume_parse(const char *text, size_t len, dl_resume_rec *r) {
    const char *p = text, *end = text + len;
    char num[32];
    memset(r, 0, sizeof *r);
    size_t ml = strlen(MAGIC);
    if (len < ml + 1 || memcmp(p, MAGIC, ml) != 0 || p[ml] != '\n') return -1;
    p += ml + 1;
    if (field(&p, end, "path", r->path, sizeof r->path) || field(&p, end, "url", r->url, sizeof r->url) ||
        field(&p, end, "total", num, sizeof num) || number(num, &r->total) ||
        field(&p, end, "chunk", num, sizeof num) || number(num, &r->chunk) ||
        field(&p, end, "etag", r->etag, sizeof r->etag) || field(&p, end, "lm", r->last_modified, sizeof r->last_modified))
        return -1;
    if (!r->chunk || !r->total) return -1;
    uint64_t n = r->total / r->chunk + (r->total % r->chunk != 0);
    if (n == 0 || n > HTTP_DL_CHUNKS_MAX) return -1;
    r->n_chunks = (uint32_t)n;
    /* The bitmap: read in place (it can be 16 KiB, too big to copy onto a small thread stack). */
    size_t bytes = (r->n_chunks + 7) / 8;
    const char *nl = memchr(p, '\n', (size_t)(end - p));
    if (!nl || (size_t)(nl - p) != 5 + bytes * 2 || memcmp(p, "done ", 5) != 0) return -1;
    p += 5;
    for (size_t i = 0; i < bytes; i++) {
        int hi = hexval((unsigned char)p[2 * i]), lo = hexval((unsigned char)p[2 * i + 1]);
        if (hi < 0 || lo < 0) return -1;
        r->done[i] = (unsigned char)(hi << 4 | lo);
    }
    /* Bits past the last piece must be clear. */
    if (r->n_chunks % 8 && (r->done[bytes - 1] >> (r->n_chunks % 8))) return -1;
    return valid(r) ? 0 : -1;
}

uint64_t dl_resume_done_bytes(const dl_resume_rec *r) {
    uint64_t sum = 0;
    for (uint32_t i = 0; i < r->n_chunks; i++) {
        if (!((r->done[i / 8] >> (i % 8)) & 1)) continue;
        uint64_t start = (uint64_t)i * r->chunk;
        sum += r->total - start < r->chunk ? r->total - start : r->chunk;
    }
    return sum;
}

int dl_resume_save(const char *file, const dl_resume_rec *r) {
    char *buf = malloc(TEXT_CAP), tmp[DL_RESUME_PATH_MAX + 8];
    int rc = -1;
    if (!buf) return -1;
    size_t n = dl_resume_format(r, buf, TEXT_CAP);
    int tl = snprintf(tmp, sizeof tmp, "%s.tmp", file);
    if (n && tl > 0 && (size_t)tl < sizeof tmp) {
        int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC | O_NOFOLLOW, 0644);
        if (fd >= 0) {
            int ok = write(fd, buf, n) == (ssize_t)n && fsync(fd) == 0;
            close(fd);
            if (ok && rename(tmp, file) == 0) rc = 0;
            else (void)unlink(tmp);
        }
    }
    free(buf);
    return rc;
}

int dl_resume_read_fd(int fd, dl_resume_rec *r) {
    char *buf = malloc(TEXT_CAP);
    int rc = -1;
    if (!buf) return -1;
    ssize_t got = read(fd, buf, TEXT_CAP - 1);
    if (got > 0 && got < TEXT_CAP - 1) {
        buf[got] = '\0';
        rc = dl_resume_parse(buf, (size_t)got, r);
    }
    free(buf);
    return rc;
}

int dl_resume_load(const char *file, dl_resume_rec *r) {
    int fd = open(file, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (fd < 0) return -1;
    int rc = dl_resume_read_fd(fd, r);
    close(fd);
    return rc;
}
