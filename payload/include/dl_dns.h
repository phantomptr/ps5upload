#ifndef PS5UPLOAD_DL_DNS_H
#define PS5UPLOAD_DL_DNS_H

/* "Download to PS5" DNS fallback (dl_net.c). Only when the PS5's own DNS finds no usable address
 * for a download's host (it failed, or answered only with a blocked address such as 0.0.0.0),
 * the host name is asked of a public DNS server: 1.1.1.1, then 8.8.8.8. One UDP question for an
 * IPv4 address; the answer comes from the network, so it is parsed with every length checked.
 * The addresses it gives still pass dl_net.c's address rules. */

#include <stddef.h>
#include <stdint.h>

enum {
    DL_DNS_MSG_CAP = 512, /* a plain UDP DNS message */
    DL_DNS_WAIT_MS = 2500, /* per server */
};

/* The question for `host`'s A record with id `id`. Its length, or 0 when the name cannot be asked
 * (empty, a label over 63 bytes, the whole over 253, or characters a DNS name does not hold). */
size_t dl_dns_query(unsigned char out[DL_DNS_MSG_CAP], const char *host, uint16_t id);

/* Reads an answer to that question: up to `max` IPv4 addresses (host order) into `out`. The
 * count, 0 when it has none, or -1 when it is not an answer to that question (another id, not a
 * response, an error code, truncated, or malformed). */
int dl_dns_parse(const unsigned char *msg, size_t len, uint16_t id, const char *host, uint32_t *out, int max);

/* Asks the public servers in turn. The count of addresses found (0 none). `cancelled` is polled
 * while waiting. */
int dl_dns_lookup(const char *host, uint32_t *out, int max, int (*cancelled)(void *), void *arg);

#endif
