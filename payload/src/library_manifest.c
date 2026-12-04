/* The shared library cache's manifest (library_manifest.h). Host-tested
 * (payload/tests/library_manifest_selftest.c): no console calls, only files under its folder and
 * the journal. */
#include "library_manifest.h"
#include "atomic_file.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "console_events.h"
#include "smbd_proto.h"
#include "webui_codec.h"

/* The console's own drives, as the daemon's console scan walks them (smbd_proto.h). */
static const char *const k_console_roots[] = { "/data/", "/mnt/usb", "/mnt/ext", NULL };

typedef struct {
    int used;
    char source[40];
    uint64_t rev;
    long long scanned_at, mtime;
    char scanned_by[64];
    uint64_t bytes, count;
    int scanning;
    long long scan_asked; /* when a scan was asked (unix s), 0 none */
} src_t;

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static char g_dir[256] = SMBD_LIB_DIR;
static src_t g_src[LIBMAN_SOURCES_MAX];
static int g_loaded;
static int (*g_rescan)(const char *, const char *);

void libman_set_dir(const char *dir) {
    pthread_mutex_lock(&g_mu);
    snprintf(g_dir, sizeof g_dir, "%s", dir);
    memset(g_src, 0, sizeof g_src);
    g_loaded = 0;
    pthread_mutex_unlock(&g_mu);
}

void libman_set_rescan(int (*rescan)(const char *, const char *)) {
    pthread_mutex_lock(&g_mu);
    g_rescan = rescan;
    pthread_mutex_unlock(&g_mu);
}

static int valid_source(const char *s) {
    size_t i, n = strlen(s);
    if (!n || n >= 40) return 0;
    for (i = 0; i < n; i++)
        if (!((s[i] >= 'a' && s[i] <= 'z') || (s[i] >= 'A' && s[i] <= 'Z') || (s[i] >= '0' && s[i] <= '9') || s[i] == '_' ||
              s[i] == '-'))
            return 0;
    return 1;
}

/* Under g_mu. */
static src_t *find(const char *source, int create) {
    int i, free_i = -1;
    for (i = 0; i < LIBMAN_SOURCES_MAX; i++) {
        if (g_src[i].used && !strcmp(g_src[i].source, source)) return &g_src[i];
        if (!g_src[i].used && free_i < 0) free_i = i;
    }
    if (!create || free_i < 0) return NULL;
    memset(&g_src[free_i], 0, sizeof g_src[free_i]);
    g_src[free_i].used = 1;
    snprintf(g_src[free_i].source, sizeof g_src[free_i].source, "%s", source);
    return &g_src[free_i];
}

/* Under g_mu: reads manifest.json once (revs survive a restart; sources found on disk without an
 * entry are picked up by stat_source). */
static void load_locked(void) {
    char path[300], *buf;
    FILE *f;
    long n;
    if (g_loaded) return;
    g_loaded = 1;
    snprintf(path, sizeof path, "%s/manifest.json", g_dir);
    if (!(f = fopen(path, "rb"))) return;
    buf = malloc(64 * 1024);
    n = buf ? (long)fread(buf, 1, 64 * 1024 - 1, f) : 0;
    fclose(f);
    if (!buf) return;
    buf[n > 0 ? n : 0] = 0;
    /* one line per source: {"source":..,"rev":..,"scanned_at":..,"scanned_by":..,"mtime":..} */
    {
        char *line = buf, *nl;
        while (line && *line) {
            char source[40], by[64];
            uint64_t rev = 0, at = 0, mt = 0, bytes = 0;
            size_t ll;
            nl = strchr(line, '\n');
            ll = nl ? (size_t)(nl - line) : strlen(line);
            if (webui_json_str(line, ll, "source", source, sizeof source) == 1 && valid_source(source)) {
                src_t *s = find(source, 1);
                if (s) {
                    (void)webui_json_u64(line, ll, "rev", &rev);
                    (void)webui_json_u64(line, ll, "scanned_at", &at);
                    (void)webui_json_u64(line, ll, "mtime", &mt);
                    (void)webui_json_u64(line, ll, "bytes", &bytes);
                    s->bytes = bytes;
                    if (webui_json_str(line, ll, "scanned_by", by, sizeof by) != 1) by[0] = 0;
                    s->rev = rev;
                    s->scanned_at = (long long)at;
                    s->mtime = (long long)mt;
                    snprintf(s->scanned_by, sizeof s->scanned_by, "%s", by);
                }
            }
            line = nl ? nl + 1 : NULL;
        }
    }
    free(buf);
}

/* Under g_mu: the manifest as lines, written whole (temp + rename in the same folder). */
static void save_locked(void) {
    char path[300], tmp[310];
    FILE *f;
    int i;
    snprintf(path, sizeof path, "%s/manifest.json", g_dir);
    snprintf(tmp, sizeof tmp, "%s/.manifest.tmp", g_dir);
    (void)mkdir(g_dir, 0777);
    if (!(f = state_file_fopen(tmp, "wb", STATE_FILE_MODE))) return;
    for (i = 0; i < LIBMAN_SOURCES_MAX; i++) {
        char by[140];
        const src_t *s = &g_src[i];
        if (!s->used) continue;
        (void)webui_json_escape(by, sizeof by, s->scanned_by, strlen(s->scanned_by));
        fprintf(f, "{\"source\":\"%s\",\"rev\":%llu,\"scanned_at\":%lld,\"scanned_by\":\"%s\",\"mtime\":%lld,\"bytes\":%llu}\n", s->source,
                (unsigned long long)s->rev, s->scanned_at, by, s->mtime, (unsigned long long)s->bytes);
    }
    if (fclose(f) == 0) (void)rename(tmp, path);
    else (void)unlink(tmp);
}

/* Under g_mu: the result file's size and time; a new result bumps rev (and lands the scan). */
static void stat_source(src_t *s) {
    char path[300];
    struct stat st;
    snprintf(path, sizeof path, "%s/%s.json", g_dir, s->source);
    if (stat(path, &st) != 0) {
        s->bytes = 0;
        return;
    }
    if ((long long)st.st_mtime != s->mtime || (uint64_t)st.st_size != s->bytes) {
        int changed = s->mtime != 0 || s->rev == 0;
        s->mtime = (long long)st.st_mtime;
        s->bytes = (uint64_t)st.st_size;
        if (changed) {
            s->rev++;
            s->scanned_at = (long long)st.st_mtime;
            s->scanning = 0;
            save_locked();
        }
    }
    if (s->scanning && s->scan_asked && time(NULL) - s->scan_asked > 20 * 60) s->scanning = 0; /* gave up */
}

/* The item count: "items":[...] elements, counted by "kind" keys (cheap; the file is the daemon's). */
#define COUNT_BUF 8192u
static uint64_t count_items(const char *dir, const char *source) {
    char path[300], *buf;
    FILE *f;
    size_t n;
    uint64_t c = 0;
    char carry[16] = "";
    snprintf(path, sizeof path, "%s/%s.json", dir, source);
    if (!(f = fopen(path, "rb"))) return 0;
    if (!(buf = malloc(COUNT_BUF))) { /* heap: an RPC worker's stack is small (mgmt_audit) */
        fclose(f);
        return 0;
    }
    while ((n = fread(buf + strlen(carry), 1, COUNT_BUF - 1 - strlen(carry), f)) > 0) {
        size_t cl = strlen(carry), tot = cl + n;
        const char *p;
        memcpy(buf, carry, cl);
        buf[tot] = 0;
        for (p = buf; (p = strstr(p, "\"kind\":")) != NULL; p += 7) c++;
        /* keep the tail, so a key cut between two reads is still found */
        cl = tot > 8 ? 8 : tot;
        memcpy(carry, buf + tot - cl, cl);
        carry[cl] = 0;
        /* a key wholly inside the carry was counted already: drop it */
        if (strstr(carry, "\"kind\":")) carry[0] = 0;
    }
    fclose(f);
    free(buf);
    return c;
}

void libman_scan_started(const char *source, const char *device_name) {
    src_t *s;
    if (!source || !valid_source(source)) return;
    pthread_mutex_lock(&g_mu);
    load_locked();
    s = find(source, 1);
    if (s) {
        stat_source(s);
        s->scanning = 1;
        s->scan_asked = (long long)time(NULL);
        snprintf(s->scanned_by, sizeof s->scanned_by, "%s", device_name && *device_name ? device_name : "");
        save_locked();
    }
    pthread_mutex_unlock(&g_mu);
}

/* Which source a console path is under: "console" for the scanned drives, else NULL. */
static const char *console_source(const char *path) {
    int i;
    if (!strncmp(path, "/data/ps5upload", 15)) return NULL; /* never walked */
    for (i = 0; k_console_roots[i]; i++)
        if (!strncmp(path, k_console_roots[i], strlen(k_console_roots[i]))) return "console";
    return NULL;
}

void libman_touched(const char *share_id, const char *path) {
    const char *source = share_id && *share_id ? share_id : (path ? console_source(path) : NULL);
    char data[CEV_DATA_MAX], p[300];
    uint64_t rev = 0;
    src_t *s;
    if (!source || !valid_source(source)) return;
    pthread_mutex_lock(&g_mu);
    load_locked();
    s = find(source, 1);
    if (s) {
        rev = ++s->rev;
        save_locked();
    }
    pthread_mutex_unlock(&g_mu);
    if (!s) return;
    (void)webui_json_escape(p, sizeof p, path ? path : "", path ? strlen(path) : 0);
    snprintf(data, sizeof data, "\"source\":\"%s\",\"paths\":[\"%s\"],\"rev\":%llu", source, p, (unsigned long long)rev);
    cev_emit("library.changed", data);
}

uint64_t libman_rev(const char *source) {
    src_t *s;
    uint64_t r = 0;
    if (!source || !valid_source(source)) return 0;
    pthread_mutex_lock(&g_mu);
    load_locked();
    s = find(source, 0);
    if (s) {
        stat_source(s);
        r = s->rev;
    }
    pthread_mutex_unlock(&g_mu);
    return r;
}

/* S into out at *len. */
static void src_json(const src_t *s, const char *dir, uint64_t count, char *out, size_t cap, size_t *len) {
    char by[140];
    int k;
    long long now = (long long)time(NULL);
    (void)webui_json_escape(by, sizeof by, s->scanned_by, strlen(s->scanned_by));
    k = snprintf(out + *len, cap - *len,
                 "{\"source\":\"%s\",\"rev\":%llu,\"scanned_at\":%lld,\"scanned_by\":\"%s\",\"count\":%llu,\"bytes\":%llu,"
                 "\"stale\":%s,\"scanning\":%s,\"path\":\"%s/%s.json\",\"icons\":\"%s/icons\"}",
                 s->source, (unsigned long long)s->rev, s->scanned_at, by, (unsigned long long)count,
                 (unsigned long long)s->bytes, s->scanned_at && now - s->scanned_at > LIBMAN_STALE_S ? "true" : "false",
                 s->scanning ? "true" : "false", dir, s->source, dir);
    if (k > 0 && (size_t)k < cap - *len) *len += (size_t)k;
}

int libman_call(const char *caller_name, const char *body, size_t n, char *out, size_t cap) {
    char op[16], source[40], dir[256];
    size_t len = 0;
    int k, i;
    if (!out || cap < 128) return -1;
    if (!body || webui_json_str(body, n, "op", op, sizeof op) != 1) op[0] = 0;
    pthread_mutex_lock(&g_mu);
    load_locked();
    snprintf(dir, sizeof dir, "%s", g_dir);
    pthread_mutex_unlock(&g_mu);
    if (!strcmp(op, "list")) {
        src_t *copy = calloc(LIBMAN_SOURCES_MAX, sizeof *copy);
        int nc = 0, first = 1;
        if (!copy) return snprintf(out, cap, "{\"ok\":false,\"err\":\"out_of_memory\"}");
        /* sources on disk without an entry yet (scanned by an older helper) */
        {
            char path[300];
            struct stat st;
            snprintf(path, sizeof path, "%s/console.json", dir);
            if (stat(path, &st) == 0) {
                pthread_mutex_lock(&g_mu);
                (void)find("console", 1);
                pthread_mutex_unlock(&g_mu);
            }
        }
        pthread_mutex_lock(&g_mu);
        for (i = 0; i < LIBMAN_SOURCES_MAX; i++)
            if (g_src[i].used) {
                stat_source(&g_src[i]);
                copy[nc++] = g_src[i];
            }
        pthread_mutex_unlock(&g_mu);
        len = (size_t)snprintf(out, cap, "{\"ok\":true,\"sources\":[");
        for (i = 0; i < nc; i++) {
            if (!first && len + 1 < cap) out[len++] = ',';
            src_json(&copy[i], dir, count_items(dir, copy[i].source), out, cap, &len);
            first = 0;
        }
        free(copy);
        if (len + 3 > cap) return snprintf(out, cap, "{\"ok\":false,\"err\":\"too_large\"}");
        memcpy(out + len, "]}", 3);
        return (int)len + 2;
    }
    if (webui_json_str(body, n, "source", source, sizeof source) != 1 || !valid_source(source))
        return snprintf(out, cap, "{\"ok\":false,\"err\":\"bad_source\"}");
    if (!strcmp(op, "get")) {
        uint64_t if_rev = 0;
        int refresh = 0, start = 0;
        src_t s;
        char path[300];
        struct stat st;
        (void)webui_json_u64(body, n, "if_rev", &if_rev);
        (void)webui_json_bool(body, n, "refresh", &refresh);
        snprintf(path, sizeof path, "%s/%s.json", dir, source);
        pthread_mutex_lock(&g_mu);
        {
            src_t *p = find(source, stat(path, &st) == 0);
            if (!p) {
                pthread_mutex_unlock(&g_mu);
                return snprintf(out, cap, "{\"ok\":false,\"err\":\"unknown_source\"}");
            }
            stat_source(p);
            s = *p;
            if (refresh && !p->scanning && (!p->scanned_at || (long long)time(NULL) - p->scanned_at > LIBMAN_STALE_S))
                start = 1;
        }
        pthread_mutex_unlock(&g_mu);
        if (start) {
            int (*fn)(const char *, const char *);
            pthread_mutex_lock(&g_mu);
            fn = g_rescan;
            pthread_mutex_unlock(&g_mu);
            if (fn && fn(source, caller_name) > 0) {
                libman_scan_started(source, caller_name);
                s.scanning = 1;
            }
        }
        if (if_rev && if_rev == s.rev)
            return snprintf(out, cap, "{\"ok\":true,\"not_modified\":true,\"rev\":%llu}", (unsigned long long)s.rev);
        len = (size_t)snprintf(out, cap, "{\"ok\":true,\"not_modified\":false,\"source\":");
        src_json(&s, dir, count_items(dir, source), out, cap, &len);
        if (len + 2 > cap) return snprintf(out, cap, "{\"ok\":false,\"err\":\"too_large\"}");
        memcpy(out + len, "}", 2);
        return (int)len + 1;
    }
    if (!strcmp(op, "rescan")) {
        int (*fn)(const char *, const char *);
        int scanning = 0, r = 0;
        pthread_mutex_lock(&g_mu);
        {
            src_t *p = find(source, 1);
            if (p) {
                stat_source(p);
                scanning = p->scanning;
            }
        }
        fn = g_rescan;
        pthread_mutex_unlock(&g_mu);
        if (!scanning && fn) r = fn(source, caller_name);
        if (r == 1) libman_scan_started(source, caller_name);
        k = snprintf(out, cap, "{\"ok\":%s,\"started\":%s,\"joined\":%s}", scanning || r > 0 ? "true" : "false",
                     r == 1 ? "true" : "false", scanning || r == 2 ? "true" : "false");
        return k;
    }
    return snprintf(out, cap, "{\"ok\":false,\"err\":\"bad_op\"}");
}
