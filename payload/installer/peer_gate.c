#include "peer_gate.h"

#include <arpa/inet.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* One line of v1/devices: a 64-digit key, two times, the address, the flag and five names of at
 * most 64 bytes. */
#define LINE_MAX_ 1024

static int asks_first(const char *dir) {
    char path[512], line[128];
    int ask = 0;
    FILE *f;
    if (snprintf(path, sizeof path, "%s/settings", dir) >= (int)sizeof path) return 1;
    if (!(f = fopen(path, "r"))) return errno != ENOENT && errno != ENOTDIR;
    while (fgets(line, sizeof line, f))
        if (!strncmp(line, "require_approval=", 17)) ask = atoi(line + 17) != 0;
    if (ferror(f)) ask = 1;
    fclose(f);
    return ask;
}

/* The address and the blocked flag of one line: fields 4 and 5, between tabs. */
static int parse_line(const char *line, uint32_t *ip, int *blocked) {
    const char *p = line;
    char *end;
    unsigned long v;
    for (int i = 0; i < 3; i++) {
        if (!(p = strchr(p, '\t'))) return 0;
        p++;
    }
    if (*p < '0' || *p > '9') return 0;
    v = strtoul(p, &end, 10);
    if (*end != '\t' || v > 0xffffffffUL || (end[1] != '0' && end[1] != '1') || end[2] != '\t') return 0;
    *ip = (uint32_t)v;
    *blocked = end[1] == '1';
    return 1;
}

int inst_peer_allowed(const char *dir, uint32_t ip) {
    char path[512], line[LINE_MAX_];
    int known = 0, blocked = 0, ask;
    FILE *f;
    if ((ntohl(ip) >> 24) == 127) return 1;
    ask = asks_first(dir);
    if (snprintf(path, sizeof path, "%s/devices", dir) < (int)sizeof path && (f = fopen(path, "r"))) {
        while (fgets(line, sizeof line, f)) {
            uint32_t at;
            int b;
            if (!parse_line(line, &at, &b) || !at || at != ip) continue;
            if (b) blocked = 1;
            else known = 1;
        }
        fclose(f);
    }
    /* Two devices can share an address (a computer and its Docker engine): one that is let in counts. */
    if (known) return 1;
    return !ask && !blocked;
}
