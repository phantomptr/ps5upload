#ifndef PS5UPLOAD_HTTP_DOWNLOAD_H
#define PS5UPLOAD_HTTP_DOWNLOAD_H

#include <stddef.h>
#include <stdint.h>

typedef struct {
    void *arg;
    int (*cancelled)(void *arg);
    /* Return an error message to stop, or NULL to proceed. Total is zero when unknown. */
    const char *(*start)(void *arg, uint64_t total);
    const char *(*write)(void *arg, const void *bytes, size_t len);
} http_download_sink;

enum { HTTP_DOWNLOAD_MESSAGE_CAP = 320 };

/* Stream one HTTP(S) GET with bounded buffering, following redirects. Returns NULL on success,
 * or an error message (a constant, or one written into `message`). */
const char *http_download(const char *url, const http_download_sink *sink,
                          char message[HTTP_DOWNLOAD_MESSAGE_CAP]);

#endif
