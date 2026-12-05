/* "Download to PS5": what a download that stopped part way keeps, so it can continue. One small
 * text file per download under /data/ps5upload/dl-resume, named after its .part
 * (console_download.c): the destination, the link, the file's size and ETag / Last-Modified, the
 * piece size and which pieces are already in the .part. A piece is recorded only after the
 * .part was synced to disk, so after a power cut the record never claims bytes that were lost.
 *
 * Records are kept for DL_RESUME_KEEP_DAYS; an older one, and its .part, are removed by the
 * leftover sweep (dl_inflight.h). The file is read back with every field checked: a damaged one
 * is ignored (the download starts from the beginning). */
#ifndef PS5UPLOAD_DL_RESUME_H
#define PS5UPLOAD_DL_RESUME_H

#include <stddef.h>
#include <stdint.h>
#include <time.h>

#include "http_download.h"

#define DL_RESUME_DIR "/data/ps5upload/dl-resume"
#define DL_RESUME_KEEP_DAYS 7
#define DL_RESUME_PATH_MAX 1024

typedef struct {
    char path[DL_RESUME_PATH_MAX]; /* the destination file */
    char url[HTTP_DL_URL_CAP];     /* the link as given */
    uint64_t total, chunk;
    uint32_t n_chunks;
    char etag[HTTP_DL_TAG_CAP];
    char last_modified[HTTP_DL_TAG_CAP];
    unsigned char done[HTTP_DL_CHUNKS_MAX / 8];
} dl_resume_rec;

/* The record as text into buf. Its length, or 0 when it does not fit or is not valid. */
size_t dl_resume_format(const dl_resume_rec *r, char *buf, size_t cap);
/* Reads text written by dl_resume_format. 0 ok, -1 not a valid record. */
int dl_resume_parse(const char *text, size_t len, dl_resume_rec *r);

/* 0 ok, -1 failed. save() writes a temporary file, syncs it and renames it over `file`. */
int dl_resume_save(const char *file, const dl_resume_rec *r);
int dl_resume_load(const char *file, dl_resume_rec *r);
/* The same from an open file (read from its current position). */
int dl_resume_read_fd(int fd, dl_resume_rec *r);

/* Bytes the record's pieces hold. */
uint64_t dl_resume_done_bytes(const dl_resume_rec *r);

#endif
