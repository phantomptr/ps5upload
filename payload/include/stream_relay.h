/* Stream & Install through the USB Ethernet adapter (#986, EXPERIMENTAL): a relay in the helper.
 *
 * Why: in Stream & Install the PS5's own installer fetches the package over HTTP from the engine
 * while it installs. The installer uses the console's network stack, which knows only the built-in
 * port; the USB adapter is driven from user space with its own TCP/IP stack (payload/usbnet/), so
 * the installer cannot reach the engine through it. The relay closes that gap:
 *
 *   engine ──(lane: TCP over the adapter)──▶ ps5u-usbnet ──▶ 127.0.0.1:SRELAY_LANE_PORT (here)
 *                                                                 │ chunk cache, read-ahead
 *   Sony's installer ──HTTP GET + Range──▶ 127.0.0.1:SRELAY_HTTP_PORT (here)
 *
 *  - The engine starts a relay through the usbnet method (`relay_start`) with the package's size,
 *    its name and the engine's own URL for it (the normal Stream & Install link, over the built-in
 *    port). The answer is a loopback URL the installer is given instead.
 *  - The engine dials SRELAY_LANE_PORT on the adapter's address (the usbnet daemon joins it to this
 *    port on 127.0.0.1) a few times; each connection is a "lane". It authenticates with the token
 *    from `relay_start`, then answers the helper's chunk requests (binary frames, below).
 *  - The installer's ranges are served from a cache of SRELAY_CHUNK-sized chunks, bounded to
 *    cache_mb. A miss asks a lane; misses and read-ahead (prefetch past each chunk the
 *    installer asks for, bounded in all) keep several lanes busy at once.
 *  - The lanes drop (a cable out, the adapter lost): with policy "fallback" (the default) the
 *    chunks the installer waits for are fetched from the engine's own URL over the console's own
 *    network until a lane is back; with policy "lane" the relay waits for the engine to dial again.
 *    Either way the installer is never told the lane blipped: at worst a request waits.
 *  - Any other name under the relay's path (a debug package's `.crc` beside it) is passed through
 *    to the engine's URL over the console's own network, uncached.
 *  - What the installer has read (exact merged byte ranges, requests, bytes) is reported by
 *    `relay_status`, so the engine judges the install's delivery by the installer's reads, never by
 *    what the relay fetched ahead.
 *
 * One relay at a time (the PS5 installs one package at a time): a new `relay_start` ends the old
 * one. A relay nobody has read from or asked about for SRELAY_IDLE_S ends by itself; rest mode ends
 * it (stream_relay_pause). Its cache is allocated at start and freed at its end.
 *
 * Lane frames, little-endian, fixed 32-byte headers (`ps5upload-core/src/stream_relay.rs` is the
 * engine's side and must match):
 *   hello    engine→helper  "SRL1" u32 version(1) u8 token[16] u64 0
 *   ack      helper→engine  "SRLA" u32 status (0 ok, 1 refused: no relay, wrong token; then closed)
 *   request  helper→engine  "SRQ1" u32 id u64 offset u32 len u32 0 u64 0
 *   response engine→helper  "SRP1" u32 id u64 offset u32 len u32 status u64 0, then len bytes
 *            status 0: len == the request's len (less only at the package's end); else len is 0.
 * Up to SRELAY_LANE_PIPE requests in flight per lane, answered in order (#986: one at a time left
 * the link idle for a round trip after every chunk); the relay keeps several lanes busy.
 *
 * Fallback fetches over the built-in port carry "X-PS5Upload-Relay: 1" so the engine does not
 * count them as the installer's progress.
 */
#ifndef PS5UPLOAD_STREAM_RELAY_H
#define PS5UPLOAD_STREAM_RELAY_H

#include <stddef.h>
#include <stdint.h>

#define SRELAY_LANE_PORT 9186
#define SRELAY_HTTP_PORT 9187
#define SRELAY_CHUNK (1024u * 1024u)
#define SRELAY_CACHE_MB_DEFAULT 32u /* the helper's other big buffers (the search index) stop at 32 MiB too */
#define SRELAY_CACHE_MB_MIN 16u
#define SRELAY_CACHE_MB_MAX 64u
#define SRELAY_READAHEAD_DEFAULT 16u
#define SRELAY_LANES_MAX 8
#define SRELAY_LANE_PIPE 2 /* chunk requests a lane keeps unanswered */
#define SRELAY_FALLBACK_CONNS 3
#define SRELAY_HTTP_CONNS_MAX 16
#define SRELAY_IDLE_S 3600
#define SRELAY_LANE_HDR 32
#define SRELAY_TOKEN_BYTES 16
#define SRELAY_RANGES_PAGE 96

/* The usbnet method's relay ops (usbnet_call hands them here). Body JSON:
 *   {"op":"relay_start","size":N,"name":"X.pkg","fallback":"http://a.b.c.d:port/path/X.pkg",
 *    "policy":"fallback"|"lane","cache_mb":N,"readahead":N}
 *     -> {"ok":true,"id":"<16 hex>","token":"<32 hex>","url":"http://127.0.0.1:9187/r/<id>/X.pkg",
 *         "lane_port":9186,"cache_mb":N,"readahead":N}
 *   {"op":"relay_status","id":"…","from":N}  -> the relay's status (stream_relay_status_json)
 *   {"op":"relay_stop","id":"…"}             -> its last status, and it ends
 * Refusals: {"ok":false,"error":"bad_request"|"bad_url"|"no_memory"|"no_listener"|"no_relay"}.
 * Returns the answer's length, or -1. */
int stream_relay_call(const char *body, size_t len, char *out, size_t cap);

/* Rest mode (power_phase via usbnet_set_paused): 1 ends the relay at once, closing every socket. */
void stream_relay_pause(int paused);
/* Helper exit. */
void stream_relay_shutdown(void);

/* ---- for the self-test (payload/tests/stream_relay_selftest.c) ---- */

/* Ports to listen on instead of the defaults (0: any free port; the answer names them). */
void stream_relay_test_ports(uint16_t http_port, uint16_t lane_port);
/* Time limits in ms: how long an installer request waits for a chunk, how long the lanes may all be
 * down before the fallback starts, how long a lane may take to answer. 0 keeps the default. */
void stream_relay_test_timing(unsigned wait_ms, unsigned grace_ms, unsigned lane_io_ms);

/* Pure parts. */
/* "http://a.b.c.d:port/path" with an IPv4 literal: 1 with the parts, 0 otherwise. */
int srelay_parse_url(const char *url, char host[16], uint16_t *port, char *path, size_t path_cap);
void srelay_put_le32(uint8_t *p, uint32_t v);
void srelay_put_le64(uint8_t *p, uint64_t v);
uint32_t srelay_le32(const uint8_t *p);
uint64_t srelay_le64(const uint8_t *p);

/* Exact merged byte ranges (inclusive): never coalesces a gap, so it never says more was read than
 * was. Full: the range is not added and `lost` counts it (the report then says less, never more). */
#define SRELAY_RANGES_MAX 2048
typedef struct {
    uint64_t start[SRELAY_RANGES_MAX], end[SRELAY_RANGES_MAX];
    size_t n;
    uint64_t lost;
} srelay_ranges_t;
void srelay_ranges_add(srelay_ranges_t *r, uint64_t start, uint64_t end);
uint64_t srelay_ranges_bytes(const srelay_ranges_t *r);

#endif
