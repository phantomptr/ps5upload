/* Host self-test: the shared library corpus (the .json files in tests/library-cases, rules in docs/library-rules.md)
 * through the PS5 page's own reader (payload/smb/smbd_library.c + payload/src/pkg_info.c). Each case's
 * folder layout is built in a temp folder with minimal packages and param files, scanned as a share is,
 * and every item the scan lists checked against the case's items (kind, type, title id, version, and
 * backport / size where the case says). The PC app's reader and the PS5 page's grouping run the same
 * cases (engine collection::cases, client console/library/cases.test.ts).
 *
 * Usage: library-cases-selftest <corpus folder> */
#include <dirent.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "smbd_fs.h"
#include "smbd_library.h"
#include "smbd_log.h"

void smbd_log(const char *fmt, ...) {
    (void)fmt;
}

#define RUNNER "payload"

static int g_fail;
static char g_root[512];

static void fail(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void fail(const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    fputs("FAIL ", stderr);
    vfprintf(stderr, fmt, ap);
    fputc('\n', stderr);
    va_end(ap);
    g_fail++;
}

/* ---- a small JSON reader (the corpus and the scan's result) ---- */

typedef struct jv {
    char t; /* 'o' object, 'a' array, 's' string, 'n' number, 'b' bool, 'z' null */
    char *s;
    double n;
    int b;
    size_t len;
    char **keys;
    struct jv **kids;
} jv;

static void jfree(jv *v) {
    size_t i;
    if (!v) return;
    for (i = 0; i < v->len; i++) {
        if (v->keys) free(v->keys[i]);
        jfree(v->kids[i]);
    }
    free(v->keys);
    free(v->kids);
    free(v->s);
    free(v);
}

static void jws(const char **p) {
    while (**p == ' ' || **p == '\n' || **p == '\r' || **p == '\t') (*p)++;
}

static char *jstr(const char **p) {
    size_t cap = 64, n = 0;
    char *out = malloc(cap);
    if (!out || **p != '"') {
        free(out);
        return NULL;
    }
    for ((*p)++; **p && **p != '"'; (*p)++) {
        char c = **p;
        if (c == '\\') {
            (*p)++;
            switch (**p) {
            case 'n': c = '\n'; break;
            case 't': c = '\t'; break;
            case 'r': c = '\r'; break;
            case 'u': {
                unsigned v = 0;
                int k;
                for (k = 1; k <= 4; k++) {
                    char h = (*p)[k];
                    v <<= 4;
                    if (h >= '0' && h <= '9') v |= (unsigned)(h - '0');
                    else if (h >= 'a' && h <= 'f') v |= (unsigned)(h - 'a' + 10);
                    else if (h >= 'A' && h <= 'F') v |= (unsigned)(h - 'A' + 10);
                    else {
                        free(out);
                        return NULL;
                    }
                }
                *p += 4;
                c = v < 0x80 ? (char)v : '?';
                break;
            }
            case '\0':
                free(out);
                return NULL;
            default: c = **p; break;
            }
        }
        if (n + 2 > cap) {
            char *nb = realloc(out, cap *= 2);
            if (!nb) {
                free(out);
                return NULL;
            }
            out = nb;
        }
        out[n++] = c;
    }
    if (**p != '"') {
        free(out);
        return NULL;
    }
    (*p)++;
    out[n] = '\0';
    return out;
}

static jv *jparse(const char **p);

static int jpush(jv *v, char *key, jv *kid) {
    char **nk = v->t == 'o' ? realloc(v->keys, (v->len + 1) * sizeof *nk) : NULL;
    jv **nv;
    if (v->t == 'o') {
        if (!nk) return -1;
        v->keys = nk;
        v->keys[v->len] = key;
    }
    nv = realloc(v->kids, (v->len + 1) * sizeof *nv);
    if (!nv) return -1;
    v->kids = nv;
    v->kids[v->len++] = kid;
    return 0;
}

static jv *jparse(const char **p) {
    jv *v = calloc(1, sizeof *v);
    if (!v) return NULL;
    jws(p);
    if (**p == '{' || **p == '[') {
        char close = **p == '{' ? '}' : ']';
        v->t = **p == '{' ? 'o' : 'a';
        (*p)++;
        jws(p);
        if (**p == close) {
            (*p)++;
            return v;
        }
        for (;;) {
            char *key = NULL;
            jv *kid;
            jws(p);
            if (v->t == 'o') {
                key = jstr(p);
                jws(p);
                if (!key || **p != ':') {
                    free(key);
                    jfree(v);
                    return NULL;
                }
                (*p)++;
            }
            kid = jparse(p);
            if (!kid || jpush(v, key, kid) != 0) {
                free(key);
                jfree(kid);
                jfree(v);
                return NULL;
            }
            jws(p);
            if (**p == ',') {
                (*p)++;
                continue;
            }
            if (**p == close) {
                (*p)++;
                return v;
            }
            jfree(v);
            return NULL;
        }
    }
    if (**p == '"') {
        v->t = 's';
        v->s = jstr(p);
        if (!v->s) {
            jfree(v);
            return NULL;
        }
        return v;
    }
    if (!strncmp(*p, "true", 4) || !strncmp(*p, "false", 5)) {
        v->t = 'b';
        v->b = **p == 't';
        *p += v->b ? 4 : 5;
        return v;
    }
    if (!strncmp(*p, "null", 4)) {
        v->t = 'z';
        *p += 4;
        return v;
    }
    {
        char *end;
        v->n = strtod(*p, &end);
        if (end == *p) {
            jfree(v);
            return NULL;
        }
        v->t = 'n';
        *p = end;
        return v;
    }
}

static const jv *jget(const jv *o, const char *key) {
    size_t i;
    if (!o || o->t != 'o') return NULL;
    for (i = 0; i < o->len; i++)
        if (!strcmp(o->keys[i], key)) return o->kids[i];
    return NULL;
}

/* The string at `key`, "" when there is none. */
static const char *js(const jv *o, const char *key) {
    const jv *v = jget(o, key);
    return v && v->t == 's' ? v->s : "";
}

/* This runner's reason to leave `o` out, or NULL. */
static const char *skipped(const jv *o) {
    const jv *v = jget(jget(o, "skip"), RUNNER);
    return v && v->t == 's' ? v->s : NULL;
}

static char *slurp(const char *path) {
    FILE *f = fopen(path, "rb");
    char *b;
    long n;
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    n = ftell(f);
    fseek(f, 0, SEEK_SET);
    b = n >= 0 ? calloc(1, (size_t)n + 1) : NULL;
    if (b && fread(b, 1, (size_t)n, f) != (size_t)n) b[0] = '\0';
    fclose(f);
    return b;
}

/* ---- the files ---- */

static void put_be32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v >> 24);
    p[1] = (uint8_t)(v >> 16);
    p[2] = (uint8_t)(v >> 8);
    p[3] = (uint8_t)v;
}
static void put_le32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)v;
    p[1] = (uint8_t)(v >> 8);
    p[2] = (uint8_t)(v >> 16);
    p[3] = (uint8_t)(v >> 24);
}
static void put_le16(uint8_t *p, uint16_t v) {
    p[0] = (uint8_t)v;
    p[1] = (uint8_t)(v >> 8);
}

/* A PARAM.SFO of the description's string keys into b (8 KiB), its CATEGORY `cat` when that is not
 * NULL. Returns its length. */
static size_t build_sfo(uint8_t *b, const jv *d, const char *cat) {
    static const char *const from[] = { "category", "title", "title_id", "content_id", "version" };
    static const char *const key[] = { "CATEGORY", "TITLE", "TITLE_ID", "CONTENT_ID", "APP_VER" };
    const char *keys[5], *vals[5];
    size_t i, n = 0, koff = 0, doff = 0, key_tab, data_tab;
    for (i = 0; i < 5; i++) {
        const char *v = i == 0 && cat ? cat : js(d, from[i]);
        if (v[0]) {
            keys[n] = key[i];
            vals[n++] = v;
        }
    }
    key_tab = 20 + n * 16;
    for (i = 0; i < n; i++) koff += strlen(keys[i]) + 1;
    data_tab = key_tab + ((koff + 3) & ~(size_t)3);
    memset(b, 0, 8192);
    memcpy(b, "\0PSF", 4);
    put_le32(b + 4, 0x101);
    put_le32(b + 8, (uint32_t)key_tab);
    put_le32(b + 12, (uint32_t)data_tab);
    put_le32(b + 16, (uint32_t)n);
    koff = 0;
    for (i = 0; i < n; i++) {
        uint8_t *e = b + 20 + i * 16;
        size_t kl = strlen(keys[i]) + 1, vl = strlen(vals[i]) + 1, cap = (vl + 3) & ~(size_t)3;
        memcpy(b + key_tab + koff, keys[i], kl);
        put_le16(e, (uint16_t)koff);
        koff += kl;
        put_le16(e + 2, 0x0204);
        put_le32(e + 4, (uint32_t)vl);
        put_le32(e + 8, (uint32_t)cap);
        put_le32(e + 12, (uint32_t)doff);
        memcpy(b + data_tab + doff, vals[i], vl);
        doff += cap;
    }
    return data_tab + doff;
}

/* A PS5 param.json of the description into out. Returns its length. */
static size_t build_json(char *out, size_t cap, const jv *d) {
    const char *cat = js(d, "category");
    int n = snprintf(out, cap,
                     "{\"applicationCategoryType\":%d,\"contentId\":\"%s\",\"contentVersion\":\"%s\","
                     "\"localizedParameters\":{\"defaultLanguage\":\"en-US\",\"en-US\":{\"titleName\":\"%s\"}},"
                     "\"titleId\":\"%s\"}",
                     !strcmp(cat, "gp") ? 1 : !strcmp(cat, "ac") ? 2 : 0, js(d, "content_id"), js(d, "version"),
                     js(d, "title"), js(d, "title_id"));
    return n > 0 && (size_t)n < cap ? (size_t)n : 0;
}

/* A PS4 package: a \x7FCNT container with PARAM.SFO (its CATEGORY from the type). */
static size_t ps4_pkg(uint8_t *b, const jv *d) {
    const char *type = js(d, "type"), *cid = js(d, "content_id");
    uint8_t *sfo = malloc(8192);
    size_t sl, data = 0x100 + 0x20;
    if (!sfo) return 0;
    sl = build_sfo(sfo, d, !strcmp(type, "update") ? "gp" : !strcmp(type, "dlc") ? "ac" : "gd");
    put_be32(b, 0x7F434E54);
    put_be32(b + 0x10, 1);
    put_be32(b + 0x18, 0x100);
    memcpy(b + 0x40, cid, strlen(cid) < 36 ? strlen(cid) : 36);
    put_be32(b + 0x74, !strcmp(type, "dlc") ? 0x1B : 0x1A);
    put_be32(b + 0x100, 0x1000);
    put_be32(b + 0x110, (uint32_t)data);
    put_be32(b + 0x114, (uint32_t)sl);
    memcpy(b + data, sfo, sl);
    free(sfo);
    return data + sl + 64;
}

/* A PS5 game or add-on: a \x7FFIH header around a \x7FCNT container; a game's carries its
 * param.json, an add-on (type 0x21) carries none. */
static size_t ps5_pkg(uint8_t *b, const jv *d) {
    const char *cid = js(d, "content_id");
    int dlc = !strcmp(js(d, "type"), "dlc");
    uint8_t *h = b + 0x1000;
    char js_text[1024];
    size_t jl = dlc ? 0 : build_json(js_text, sizeof js_text, d);
    memcpy(b, "\x7F" "FIH", 4);
    put_le16(b + 6, 3);
    put_le32(b + 0x58, 0x1000);
    put_be32(h, 0x7F434E54);
    memcpy(h + 0x40, cid, strlen(cid) < 36 ? strlen(cid) : 36);
    put_be32(h + 0x74, dlc ? 0x21 : 0x20);
    put_be32(h + 0x78, dlc ? 0x0a020000 : 0x02020000);
    put_be32(h + 0x10, jl ? 1 : 0);
    put_be32(h + 0x18, 0x100);
    if (jl) {
        put_be32(h + 0x100, 0x2000);
        put_be32(h + 0x110, 0x120);
        put_be32(h + 0x114, (uint32_t)jl);
        memcpy(h + 0x120, js_text, jl);
    }
    return 0x1000 + 0x120 + jl + 64;
}

/* A PS5 update as a patch package (\x7FLIH): the patched package's \x7FFIH block at 0x1000 and its
 * \x7FCNT container (param.json only, the game's own: category 0) at 0x2000. */
static size_t ps5_patch(uint8_t *b, const jv *d) {
    uint8_t *h = b + 0x2000;
    const char *cid = js(d, "content_id");
    char js_text[1024];
    size_t jl, end;
    jl = build_json(js_text, sizeof js_text, d);
    end = 0x2000 + 0x120 + jl;
    memcpy(b, "\x7F" "LIH", 4);
    put_le32(b + 0x18, (uint32_t)end);
    put_le32(b + 0x20, 0x1000);
    put_le32(b + 0x28, 0x1000);
    put_le32(b + 0x30, 0x2000);
    put_le32(b + 0x38, (uint32_t)(end - 0x2000));
    put_be32(b + 0x1000, 0x7F464948);
    put_le16(b + 0x1006, 3);
    put_be32(h, 0x7F434E54);
    put_be32(h + 0x10, 1);
    put_be32(h + 0x18, 0x100);
    memcpy(h + 0x40, cid, strlen(cid) < 36 ? strlen(cid) : 36);
    put_be32(h + 0x100, 0x2000);
    put_be32(h + 0x110, 0x120);
    put_be32(h + 0x114, (uint32_t)jl);
    memcpy(h + 0x120, js_text, jl);
    return end;
}

static int mkdirs(const char *path) {
    char p[2048], *s;
    if (snprintf(p, sizeof p, "%s", path) >= (int)sizeof p) return -1;
    for (s = p + 1; *s; s++)
        if (*s == '/') {
            *s = '\0';
            mkdir(p, 0777);
            *s = '/';
        }
    return 0;
}

/* Lays one of a case's files out under g_root. */
static int put_file(const jv *f) {
    const char *rel = js(f, "path");
    const jv *pkg = jget(f, "pkg"), *param = jget(f, "param"), *size = jget(f, "size");
    char path[2048];
    uint8_t *b = calloc(1, 65536);
    size_t n = 0;
    FILE *fp;
    int rc = -1;
    if (!b || snprintf(path, sizeof path, "%s/%s", g_root, rel) >= (int)sizeof path || mkdirs(path) != 0) goto out;
    if (pkg) {
        const char *plat = js(pkg, "platform"), *type = js(pkg, "type");
        if (!strcmp(plat, "ps5") && !strcmp(type, "update")) n = ps5_patch(b, pkg);
        else if (!strcmp(plat, "ps5")) n = ps5_pkg(b, pkg);
        else n = ps4_pkg(b, pkg);
    } else if (param) {
        size_t l = strlen(rel);
        if (l > 5 && !strcmp(rel + l - 5, ".json")) n = build_json((char *)b, 65536, param);
        else n = build_sfo(b, param, NULL);
    }
    fp = fopen(path, "wb");
    if (!fp) goto out;
    if (n && fwrite(b, 1, n, fp) != n) {
        fclose(fp);
        goto out;
    }
    fclose(fp);
    if (size && size->t == 'n' && size->n > (double)n && truncate(path, (off_t)size->n) != 0) goto out;
    rc = 0;
out:
    free(b);
    return rc;
}

/* "01.000.300" -> "1.0.300", as the PC app keeps versions (ps5upload_pkg::kind::normalize_version):
 * the first part and any longer than two digits lose their leading zeros. */
static void norm_version(const char *v, char *out, size_t cap) {
    size_t k = 0;
    int i = 0;
    while (*v == ' ') v++;
    out[0] = '\0';
    while (*v) {
        const char *dot = strchr(v, '.'), *e = dot ? dot : v + strlen(v), *s = v;
        size_t l, j;
        int digits = 1;
        while (s < e && *s == ' ') s++;
        while (e > s && e[-1] == ' ') e--;
        l = (size_t)(e - s);
        for (j = 0; j < l; j++) digits &= s[j] >= '0' && s[j] <= '9';
        if (l) {
            if (k && k + 1 < cap) out[k++] = '.';
            if (digits && (i == 0 || l > 2)) {
                while (l > 1 && *s == '0') {
                    s++;
                    l--;
                }
            }
            for (j = 0; j < l && k + 1 < cap; j++) out[k++] = s[j];
            out[k] = '\0';
        }
        i++;
        if (!dot) break;
        v = dot + 1;
    }
}

/* The corpus's word for an item's type. */
static const char *type_word(const char *t) {
    if (!strcmp(t, "patch")) return "update";
    if (!strcmp(t, "app")) return "game";
    return t;
}

/* ---- one case ---- */

static int in_skipped_game(const jv *c, const char *path) {
    const jv *games = jget(c, "games");
    size_t i, k;
    for (i = 0; games && i < games->len; i++) {
        const jv *parts = jget(games->kids[i], "parts");
        if (!skipped(games->kids[i])) continue;
        for (k = 0; parts && k < parts->len; k++)
            if (parts->kids[k]->t == 's' && !strcmp(parts->kids[k]->s, path)) return 1;
    }
    return 0;
}

static void run_case(const char *name, const jv *c, const char *out_dir) {
    const jv *files = jget(c, "files"), *want = jget(c, "items"), *items, *got;
    char rm[1200], json_path[1100];
    char *text;
    const char *at;
    size_t i, k, rl = strlen(g_root);
    xfs_t fs;
    copy_progress_t pr;
    if (snprintf(rm, sizeof rm, "rm -rf '%s'", g_root) >= (int)sizeof rm || system(rm) != 0 || mkdir(g_root, 0777) != 0) {
        fail("%s: no fresh root", name);
        return;
    }
    for (i = 0; files && i < files->len; i++)
        if (put_file(files->kids[i]) != 0) fail("%s: could not write %s", name, js(files->kids[i], "path"));
    localfs_init(&fs);
    memset(&pr, 0, sizeof pr);
    if (lib_scan(&fs, "cases", g_root, NULL, out_dir, NULL, &pr) != 0) {
        fail("%s: the scan failed", name);
        return;
    }
    snprintf(json_path, sizeof json_path, "%s/cases.json", out_dir);
    text = slurp(json_path);
    at = text;
    got = text ? jparse(&at) : NULL;
    items = jget(got, "items");
    if (!items) {
        fail("%s: no result", name);
        free(text);
        jfree((jv *)got);
        return;
    }
    /* every listed item is one the case names, as it says */
    for (i = 0; i < items->len; i++) {
        const jv *it = items->kids[i], *w = NULL;
        const char *path = js(it, "path");
        char a[64], b[64];
        if (strncmp(path, g_root, rl) == 0 && path[rl] == '/') path += rl + 1;
        for (k = 0; want && k < want->len && !w; k++)
            if (!strcmp(js(want->kids[k], "path"), path)) w = want->kids[k];
        if (in_skipped_game(c, path)) continue;
        if (!w) {
            fail("%s: %s listed, not in the case's items", name, path);
            continue;
        }
        if (strcmp(js(it, "kind"), js(w, "kind")) != 0) fail("%s: %s: kind %s, want %s", name, path, js(it, "kind"), js(w, "kind"));
        if (jget(w, "type") && jget(w, "type")->t == 's' && strcmp(type_word(js(it, "type")), js(w, "type")) != 0)
            fail("%s: %s: type %s, want %s", name, path, js(it, "type"), js(w, "type"));
        if (strcmp(js(it, "title_id"), js(w, "title_id")) != 0)
            fail("%s: %s: title id \"%s\", want \"%s\"", name, path, js(it, "title_id"), js(w, "title_id"));
        norm_version(js(it, "version"), a, sizeof a);
        norm_version(js(w, "version"), b, sizeof b);
        if (strcmp(a, b) != 0) fail("%s: %s: version \"%s\", want \"%s\"", name, path, a, b);
        if (jget(w, "backport") && jget(w, "backport")->t == 'b') {
            const jv *bp = jget(it, "backport");
            if (!bp || bp->t != 'b' || bp->b != jget(w, "backport")->b) fail("%s: %s: backport is not as the case says", name, path);
        }
        if (jget(w, "size") && jget(w, "size")->t == 'n') {
            const jv *sz = jget(it, "size");
            if (!sz || sz->n != jget(w, "size")->n)
                fail("%s: %s: size %.0f, want %.0f", name, path, sz ? sz->n : -1.0, jget(w, "size")->n);
        }
    }
    /* every item the case names is listed */
    for (k = 0; want && k < want->len; k++) {
        const char *wp = js(want->kids[k], "path");
        int found = 0;
        if (in_skipped_game(c, wp)) continue;
        for (i = 0; i < items->len && !found; i++) {
            const char *path = js(items->kids[i], "path");
            if (strncmp(path, g_root, rl) == 0 && path[rl] == '/') path += rl + 1;
            found = !strcmp(path, wp);
        }
        if (!found) fail("%s: item %s not listed", name, wp);
    }
    free(text);
    jfree((jv *)got);
}

static int by_name(const void *a, const void *b) { return strcmp(*(char *const *)a, *(char *const *)b); }

int main(int argc, char **argv) {
    char tmpl[] = "/tmp/ps5u-libcases-XXXXXX", *base, out_dir[600], rm[700];
    char *names[256];
    size_t n = 0, i;
    DIR *d;
    struct dirent *e;
    if (argc != 2) {
        fprintf(stderr, "usage: %s <tests/library-cases>\n", argv[0]);
        return 2;
    }
    d = opendir(argv[1]);
    if (!d) {
        perror(argv[1]);
        return 2;
    }
    while ((e = readdir(d)) != NULL && n < 256) {
        size_t l = strlen(e->d_name);
        if (l > 5 && !strcmp(e->d_name + l - 5, ".json")) names[n++] = strdup(e->d_name);
    }
    closedir(d);
    qsort(names, n, sizeof *names, by_name);
    if (n < 10) fail("only %zu cases in %s", n, argv[1]);
    base = mkdtemp(tmpl);
    if (!base) return 1;
    snprintf(g_root, sizeof g_root, "%s/root", base);
    snprintf(out_dir, sizeof out_dir, "%s/out", base);
    for (i = 0; i < n; i++) {
        char path[1200];
        char *text;
        const char *at;
        jv *c;
        snprintf(path, sizeof path, "%s/%s", argv[1], names[i]);
        text = slurp(path);
        at = text;
        c = text ? jparse(&at) : NULL;
        names[i][strlen(names[i]) - 5] = '\0';
        if (!c) {
            fail("%s: not JSON", names[i]);
        } else if (skipped(c)) {
            printf("%s: not checked here: %s\n", names[i], skipped(c));
        } else {
            run_case(names[i], c, out_dir);
        }
        jfree(c);
        free(text);
        free(names[i]);
    }
    snprintf(rm, sizeof rm, "rm -rf '%s'", base);
    if (system(rm) != 0) fprintf(stderr, "could not remove %s\n", base);
    if (g_fail) {
        fprintf(stderr, "%d failure(s)\n", g_fail);
        return 1;
    }
    printf("library cases selftest: %zu cases ok\n", n);
    return 0;
}
