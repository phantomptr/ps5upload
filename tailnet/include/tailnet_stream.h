#ifndef TAILNET_STREAM_H
#define TAILNET_STREAM_H

#include <stddef.h>

/* A blocking TCP stream with a timeout per operation and optional verified TLS. */
typedef struct tn_stream tn_stream;

/* Resolves `host` with the system resolver, so the console's own DNS settings apply. */
int tn_stream_open(tn_stream **out, const char *host, int port, int https, int timeout_ms);
int tn_stream_write(tn_stream *s, const void *buf, size_t len);
int tn_stream_read(tn_stream *s, void *buf, size_t len);
void tn_stream_close(tn_stream *s);

#endif
