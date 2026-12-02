/* Cross check of the two sides of Stream & Install's USB relay (not part of make test-payload): runs the helper's real relay (stream_relay.c) and acts as the PS5's installer,
 * while the engine's real Rust lane code (relay.rs, an ignored test) serves the chunks. Prints one
 * line for the Rust side, then reads the whole package by ranges and checks every byte. */
#include "stream_relay.h"

#include <arpa/inet.h>
#include <inttypes.h>
#include <netinet/in.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

static uint8_t pat(uint64_t i) { return (uint8_t)((i * 2654435761u) >> 11) ^ (uint8_t)(i >> 20); }

static int dial(uint16_t port) {
    struct sockaddr_in a;
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    memset(&a, 0, sizeof a);
    a.sin_family = AF_INET;
    a.sin_port = htons(port);
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (connect(fd, (struct sockaddr *)&a, sizeof a)) return -1;
    return fd;
}

static int jstr(const char *j, const char *key, char *out, size_t cap) {
    char k[64];
    const char *p, *e;
    snprintf(k, sizeof k, "\"%s\":\"", key);
    p = strstr(j, k);
    if (!p) return 0;
    p += strlen(k);
    e = strchr(p, '"');
    if (!e || (size_t)(e - p) >= cap) return 0;
    memcpy(out, p, (size_t)(e - p));
    out[e - p] = 0;
    return 1;
}

int main(void) {
    const uint64_t size = 37ull * 1024 * 1024 + 4321;
    char out[8192], id[20], url[256], tok[40], body[512];
    uint16_t http_port, lane_port;
    uint64_t bad = 0, got = 0;
    signal(SIGPIPE, SIG_IGN);
    stream_relay_test_ports(0, 0);
    snprintf(body, sizeof body,
             "{\"op\":\"relay_start\",\"size\":%" PRIu64 ",\"name\":\"X.pkg\",\"fallback\":\"http://127.0.0.1:9/x/X.pkg\",\"policy\":\"lane\"}",
             size);
    if (stream_relay_call(body, strlen(body), out, sizeof out) <= 0 || !jstr(out, "id", id, sizeof id) ||
        !jstr(out, "url", url, sizeof url) || !jstr(out, "token", tok, sizeof tok)) {
        fprintf(stderr, "start: %s\n", out);
        return 2;
    }
    lane_port = (uint16_t)strtoul(strstr(out, "\"lane_port\":") + 12, NULL, 10);
    http_port = (uint16_t)strtoul(strstr(url, "127.0.0.1:") + 10, NULL, 10);
    printf("LANE %u TOKEN %s SIZE %" PRIu64 "\n", lane_port, tok, size);
    fflush(stdout);
    for (uint64_t off = 0; off < size; off += 3 * 1024 * 1024 + 17) {
        uint64_t end = off + 3 * 1024 * 1024 + 16;
        char req[256], head[2048];
        size_t have = 0;
        int fd = dial(http_port), n;
        char *e;
        uint64_t cl, i = 0;
        if (end >= size) end = size - 1;
        n = snprintf(req, sizeof req, "GET %s HTTP/1.1\r\nRange: bytes=%" PRIu64 "-%" PRIu64 "\r\n\r\n", strstr(url, "/r/"), off, end);
        send(fd, req, (size_t)n, 0);
        for (;;) {
            ssize_t k = recv(fd, head + have, sizeof head - 1 - have, 0);
            if (k <= 0) return 3;
            have += (size_t)k;
            head[have] = 0;
            if ((e = strstr(head, "\r\n\r\n"))) break;
        }
        if (strncmp(head, "HTTP/1.1 206", 12)) return 4;
        cl = strtoull(strstr(head, "Content-Length: ") + 16, NULL, 10);
        for (char *p = e + 4; p < head + have; p++, i++) bad += (uint8_t)*p != pat(off + i);
        while (i < cl) {
            uint8_t b[65536];
            ssize_t k = recv(fd, b, sizeof b, 0);
            if (k <= 0) return 5;
            for (ssize_t j = 0; j < k; j++, i++) bad += b[j] != pat(off + i);
        }
        got += i;
        close(fd);
    }
    snprintf(body, sizeof body, "{\"op\":\"relay_stop\",\"id\":\"%s\"}", id);
    stream_relay_call(body, strlen(body), out, sizeof out);
    fprintf(stderr, "driver: read %" PRIu64 " of %" PRIu64 " bytes, %" PRIu64 " wrong\nfinal: %.300s\n", got, size, bad, out);
    return got == size && bad == 0 ? 0 : 1;
}
