/* Host self-test of the console's package rename (pkg_name.c, #1140), mirroring the engine's
 * ps5upload_fpkg::pkg_name tests on a real fake package: payload/tests/fixtures/pkg_name_fixture.pkg.gz,
 * built by the app's own package builder (engine app-pkg) from a folder whose param.json is the
 * engine tests' pretty_param_with_a_top_name (indented, CRLF, en-US/fr-FR with one name, ja-JP its
 * own, and a top-level titleName). The root Makefile unpacks it and passes its path.
 *
 * Reference vectors (SHA3-256, CRC-32C, CRC-32, and the RSA block from fpkg rsa.rs's test) check the
 * primitives against independent implementations; every rename is then read back by the reader,
 * by the package preview (pkg_info.c), and checked for bytes outside the plan.
 *
 *   pkg_name_selftest <fixture.pkg> <ps4.pkg>  run the tests
 *   pkg_name_selftest --names <file.pkg>       print what a package's names read as (JSON)
 *   pkg_name_selftest --rename <file.pkg> <n>  rename it in place (for a cross-check with the engine) */
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "../src/pkg_name.c"

static int failures = 0;

#define CHECK(expr)                                                 \
    do {                                                            \
        if (!(expr)) {                                              \
            fprintf(stderr, "FAIL line %d: %s\n", __LINE__, #expr); \
            failures++;                                             \
        }                                                           \
    } while (0)

#define MARKED "Rise of the Example-example.invalid-abc"
#define CONTENT_ID "UP0000-PPSA01234_00-TESTGAME00000000"

static char g_dir[512];

static uint8_t *slurp(const char *path, size_t *n) {
    struct stat st;
    uint8_t *b;
    int fd = open(path, O_RDONLY);
    if (fd < 0 || fstat(fd, &st) != 0) {
        if (fd >= 0) close(fd);
        return NULL;
    }
    *n = (size_t)st.st_size;
    b = malloc(*n ? *n : 1);
    if (b && rd_fd(fd, 0, b, *n) != 0) {
        free(b);
        b = NULL;
    }
    close(fd);
    return b;
}

static void spill(const char *path, const uint8_t *b, size_t n) {
    int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd < 0 || wr(fd, 0, b, n) != 0) {
        fprintf(stderr, "cannot write %s\n", path);
        exit(2);
    }
    close(fd);
}

static void hex(const uint8_t *b, size_t n, char *out) {
    size_t i;
    for (i = 0; i < n; i++) snprintf(out + 2 * i, 3, "%02x", b[i]);
}

static int names_of(const char *path, pkg_names_t *n, char *err, size_t cap) {
    int fd = open(path, O_RDONLY), rc;
    if (fd < 0) return -9;
    rc = pkg_name_read(fd, n, err, cap);
    close(fd);
    return rc;
}

static int plan_of(const char *path, const pkg_name_change_t *c, pkg_name_plan_t *p, char *err, size_t cap) {
    int fd = open(path, O_RDONLY), rc;
    if (fd < 0) return -9;
    rc = pkg_name_plan(fd, c, p, err, cap);
    close(fd);
    return rc;
}

static int check_of(const char *path, const pkg_name_plan_t *p, char *err, size_t cap) {
    int fd = open(path, O_RDONLY), rc;
    if (fd < 0) return -9;
    rc = pkg_name_check(fd, p, err, cap);
    close(fd);
    return rc;
}

/* The plan's bytes into the file, as plainly as can be (skip: one patch left out, or -1). */
static void apply_plain(const char *path, const pkg_name_plan_t *p, int skip) {
    int fd = open(path, O_RDWR), i;
    for (i = 0; i < p->npatches; i++)
        if (i != skip) (void)wr(fd, p->patches[i].offset, p->patches[i].data, p->patches[i].len);
    close(fd);
}

/* Every byte outside the plan's patches is as it was, and the length too. */
static int only_the_patches(const uint8_t *a, size_t an, const uint8_t *b, size_t bn, const pkg_name_plan_t *p) {
    uint8_t *planned;
    size_t i;
    int k, ok = 1;
    if (an != bn) return 0;
    planned = calloc(an, 1);
    for (k = 0; k < p->npatches; k++) memset(planned + p->patches[k].offset, 1, p->patches[k].len);
    for (i = 0; i < an; i++)
        if (a[i] != b[i] && !planned[i]) {
            ok = 0;
            break;
        }
    free(planned);
    return ok;
}

static char *manifest_of(const char *path) {
    int fd = open(path, O_RDONLY);
    struct stat st;
    si_t si;
    char err[200];
    char *x = NULL;
    pkg_name_src_t src;
    fstat(fd, &st);
    CHECK(fd_src(&fd, &src) == 0);
    if (si_read(&src, (uint64_t)st.st_size, &si, err, sizeof err) == 1 && si.xml.ok) {
        uint8_t *b = read_alloc(&src, (uint64_t)st.st_size, si.xml.offset, si.xml.size);
        if (b) {
            CHECK(pkg_name_crc32(0, b, (size_t)si.xml.size) == si.xml.crc);
            x = malloc((size_t)si.xml.size + 1);
            memcpy(x, b, (size_t)si.xml.size);
            x[si.xml.size] = '\0';
            free(b);
        }
    }
    close(fd);
    return x;
}

static void preview_title(const char *path, char *out, size_t cap) {
    int fd = open(path, O_RDONLY);
    struct stat st;
    pkg_info_t info;
    pkg_name_src_t src;
    fstat(fd, &st);
    memset(&info, 0, sizeof info);
    out[0] = '\0';
    if (fd_src(&fd, &src) == 0 && !pkg_info_read(src_read_cb, &src, (uint64_t)st.st_size, &info))
        snprintf(out, cap, "%s", info.title);
    close(fd);
}

static const char *fresh(const uint8_t *pkg, size_t n, const char *name) {
    static char path[1024];
    snprintf(path, sizeof path, "%s/%s", g_dir, name);
    spill(path, pkg, n);
    return path;
}

static pkg_name_change_t one(const char *name, int all) {
    pkg_name_change_t c;
    memset(&c, 0, sizeof c);
    c.name = name;
    c.all_languages = all;
    return c;
}

/* ---- the primitives ---- */

static void test_vectors(void) {
    uint8_t d[32], msg[32], sig[384];
    char h[800];
    int i;
    pkg_name_sha3("abc", 3, d);
    hex(d, 32, h);
    CHECK(!strcmp(h, "3a985da74fe225b2045c172d6bd390bd855f086e3e9d525b46bfe24511431532"));
    pkg_name_sha3("", 0, d);
    hex(d, 32, h);
    CHECK(!strcmp(h, "a7ffc6f8bf1ed76651c14756a061d662f580ff4de43b49fa82d80a4b80f8434a"));
    {
        /* 200 'a': two blocks of the sponge (rate 136) */
        char a[200];
        memset(a, 'a', sizeof a);
        pkg_name_sha3(a, sizeof a, d);
        hex(d, 32, h);
        CHECK(!strcmp(h, "cce34485baf2bf2aca99b94833892a4f52896d3d153f7b840cc4f9fe695f1387"));
    }
    CHECK(pkg_name_crc32c(0, "123456789", 9) == 0xE3069283u);
    CHECK(pkg_name_crc32(0, "123456789", 9) == 0xCBF43926u);
    CHECK(pkg_name_crc32(pkg_name_crc32(0, "1234", 4), "56789", 5) == 0xCBF43926u);
    for (i = 0; i < 32; i++) msg[i] = (uint8_t)i;
    pkg_name_rsa_metadata(msg, 32, sig);
    hex(sig, 384, h);
    CHECK(!strcmp(h, "43c644ee5d4d2989aa602457e2a368486f1f90c659d7505b8d14dd9a81fdd4c2ff6a84691562e067960a1f00ec05d985b4e"
                     "786cf6b8045021ce2624daba3cbb51f0d16279a6a7f942c2b4a75cfbf1975c44f1c615b3f32f643f2c38ba96ce5eaeba8aa4"
                     "bd383bb0f5828e930c96ea0a7117d52df69256157b393f84f48a51c6b4613d603be6faa6da93abb17776d0df8cc845db02b"
                     "f0c1343c6a29b292ed086b7bc10076c1055b52df14adc52c647184db41e0117a52a330f56db832a7073a0089d64016a0d43"
                     "6bae711b4ef7ded932b1237238ce5fc742bf7cacccdcecc6472b6b2bd005ef20622db9b68ad56676c559afd3975f32272c2"
                     "4684f5b08774dcaef7a371033495f864755af0b6320d23c56fbc239c5198687beee22602b2a68c7e8ad25bced42eeeb4869"
                     "36dc7a8521f9e45284d96db7f04c51c498ba01095900bdbee9bb07bf5b56e7e07cae48feb38cc9c2d5cd9319d5d38e0ce48"
                     "37bb6ef781857a9e152ef32b4f1cc2e2654bb26ac14731fbbcfc8a1cd2696491e3100179a2"));
}

static void test_clean_name(void) {
    char out[PKG_NAME_TEXT_CAP], err[300], big[200];
    const char *code;
    CHECK(pkg_name_clean("   ", out, sizeof out, &code, err, sizeof err) == PKG_NAME_ERR_REFUSED &&
          !strcmp(code, "name_empty") && strstr(err, "empty"));
    CHECK(pkg_name_clean("two\nlines", out, sizeof out, &code, err, sizeof err) == PKG_NAME_ERR_REFUSED &&
          !strcmp(code, "name_control") && strstr(err, "control character"));
    CHECK(pkg_name_clean("tab\there", out, sizeof out, &code, err, sizeof err) == PKG_NAME_ERR_REFUSED);
    CHECK(pkg_name_clean("c1\xC2\x85x", out, sizeof out, &code, err, sizeof err) == PKG_NAME_ERR_REFUSED);
    CHECK(pkg_name_clean("bad \xFF utf8", out, sizeof out, &code, err, sizeof err) == PKG_NAME_ERR_REFUSED);
    memset(big, 'x', 128);
    big[128] = '\0';
    CHECK(pkg_name_clean(big, out, sizeof out, &code, err, sizeof err) == PKG_NAME_ERR_REFUSED &&
          !strcmp(code, "name_too_long") && strstr(err, "at most 127"));
    big[127] = '\0';
    CHECK(pkg_name_clean(big, out, sizeof out, &code, err, sizeof err) == 0 && strlen(out) == 127);
    /* trimmed: ASCII and wide spaces (U+3000), the inside kept */
    CHECK(pkg_name_clean("\xE3\x80\x80  Rise  of \xE3\x80\x80", out, sizeof out, &code, err, sizeof err) == 0 &&
          !strcmp(out, "Rise  of"));
}

/* ---- param.json and the manifest, in memory ---- */

static void test_param(void) {
    static const char compact_p[] = "{\"contentId\":\"" CONTENT_ID "\",\"localizedParameters\":{\"defaultLanguage\":\"en-US\","
                                    "\"en-US\":{\"titleName\":\"" MARKED "\"}},\"titleId\":\"PPSA01234\"}";
    char err[300];
    pdoc_t *d = scan_param((const uint8_t *)compact_p, strlen(compact_p), err, sizeof err);
    edit_t ed;
    uint8_t *out;
    CHECK(d && d->n == 1 && !strcmp(d->nm[0].key, "en-US") && !strcmp(d->nm[0].value, MARKED));
    CHECK(d && pdoc_default(d) == 0 && d->nws == 0);
    /* no whitespace to give up: one byte more does not fit; the same length and shorter do */
    if (d) {
        int w[1] = { 0 };
        CHECK(param_room(d, w, 1) == strlen(MARKED));
        ed.i = 0;
        snprintf(ed.name, sizeof ed.name, "%s!", MARKED);
        out = edit_param((const uint8_t *)compact_p, strlen(compact_p), d, &ed, 1, err, sizeof err);
        CHECK(!out && strstr(err, "too long for this package"));
        free(out);
        snprintf(ed.name, sizeof ed.name, "Short \"q\" \\ x");
        out = edit_param((const uint8_t *)compact_p, strlen(compact_p), d, &ed, 1, err, sizeof err);
        CHECK(out != NULL);
        if (out) {
            pdoc_t *b = scan_param(out, strlen(compact_p), err, sizeof err);
            CHECK(b && b->n == 1 && !strcmp(b->nm[0].value, "Short \"q\" \\ x"));
            static const char want[] = "\"titleName\":\"Short \\\"q\\\" \\\\ x\"";
            CHECK(memmem(out, strlen(compact_p), want, strlen(want)) != NULL);
            pdoc_free(b);
        }
        free(out);
    }
    pdoc_free(d);

    /* a byte-order mark, zero padding, a top-level name and escapes read; \u escapes decode */
    {
        static const uint8_t padded[] = "\xEF\xBB\xBF{\"titleName\": \"Top \\u00e9\\ud83d\\ude00\",\n"
                                        "  \"localizedParameters\": {\"ja-JP\": {\"titleName\": \"x\"}}}\n\0\0\0";
        pdoc_t *p = scan_param(padded, sizeof padded - 1, err, sizeof err);
        CHECK(p && p->n == 2 && p->nm[0].key[0] == '\0' && !strcmp(p->nm[0].value, "Top \xC3\xA9\xF0\x9F\x98\x80"));
        CHECK(p && pdoc_default(p) == 0); /* no default language: the top-level one */
        pdoc_free(p);
    }
    /* what does not read */
    {
        static const char *const bad[] = { "[1]", "{\"a\":1} x", "{\"a\":\"\\q\"}", "{\"a\":\"\\ud800\"}",
                                           "{\"a\":\"line\nbreak\"}", "{\"a\":", "{\"a\" 1}" };
        size_t i;
        for (i = 0; i < sizeof bad / sizeof bad[0]; i++) {
            pdoc_t *p = scan_param((const uint8_t *)bad[i], strlen(bad[i]), err, sizeof err);
            CHECK(p == NULL);
            pdoc_free(p);
        }
    }
}

static void test_manifest(void) {
    static const char xml[] = "<?xml version=\"1.0\"?>\n<psproject>\n  <volume>\n    <titleName>" MARKED
                              "</titleName>\n    <x>1</x>\n  </volume>\n</psproject>\n";
    char err[300];
    uint8_t *out = NULL;
    size_t n = strlen(xml);
    CHECK(manifest_room((const uint8_t *)xml, n, MARKED) == strlen(MARKED) + 2 + 4 + 4 + 2);
    CHECK(manifest_room((const uint8_t *)xml, n, "other") == (size_t)-1);
    CHECK(set_manifest_name((const uint8_t *)xml, n, MARKED, "A & <B>", &out, err, sizeof err) == 1);
    if (out) {
        CHECK(memmem(out, n, "<titleName>A &amp; &lt;B&gt;</titleName>", 40) != NULL);
        free(out);
        out = NULL;
    }
    /* longer: indentation given up, nearest after the name first; the length kept */
    CHECK(set_manifest_name((const uint8_t *)xml, n, MARKED, MARKED "-longer", &out, err, sizeof err) == 1);
    if (out) {
        static const char want[] = "<titleName>" MARKED "-longer</titleName>\n<x>";
        CHECK(memmem(out, n, want, strlen(want)) != NULL);
        free(out);
        out = NULL;
    }
    {
        char big[200];
        memset(big, 'y', 120);
        big[120] = '\0';
        CHECK(set_manifest_name((const uint8_t *)xml, n, MARKED, big, &out, err, sizeof err) == -1 &&
              strstr(err, "manifest"));
    }
    CHECK(set_manifest_name((const uint8_t *)xml, n, "not it", "x", &out, err, sizeof err) == 0 && !out);
    /* a digest is set only over the one it holds, in its own case */
    {
        char dx[400];
        uint8_t was[32], now[32];
        int i, k;
        k = snprintf(dx, sizeof dx, "<a><param-digest>");
        for (i = 0; i < 32; i++) {
            was[i] = (uint8_t)(i * 7);
            now[i] = (uint8_t)(255 - i);
            k += snprintf(dx + k, sizeof dx - (size_t)k, "0x%02X%s", was[i], i < 31 ? ", " : "");
        }
        k += snprintf(dx + k, sizeof dx - (size_t)k, "</param-digest></a>");
        CHECK(set_manifest_digest((uint8_t *)dx, (size_t)k, "param-digest", was, now, err, sizeof err) == 0);
        CHECK(strstr(dx, "0xFF, 0xFE") != NULL);
        CHECK(set_manifest_digest((uint8_t *)dx, (size_t)k, "param-digest", was, now, err, sizeof err) == -1);
        CHECK(set_manifest_digest((uint8_t *)dx, (size_t)k, "body-digest", was, now, err, sizeof err) == 0);
    }
}

/* ---- a real package ---- */

/* ---- a package on a share: renamed in what is read (#1140) ---- */

typedef struct {
    const uint8_t *b;
    size_t n;
    int fail_at; /* the read that fails (1-based), or 0 */
    int reads;
} mem_t;

static int mem_read(void *ctx, uint64_t off, void *buf, size_t len) {
    mem_t *m = ctx;
    m->reads++;
    if (m->fail_at && m->reads >= m->fail_at) return -1;
    if (off > m->n || len > m->n - off) return -1;
    memcpy(buf, m->b + off, len);
    return 0;
}

/* The package as served: read in `chunk`-sized pieces from the original, each with the patches laid
 * over it, as the SMB daemon's blocks are. */
static uint8_t *served(const uint8_t *pkg, size_t n, const pkg_name_plan_t *p, size_t chunk) {
    uint8_t *out = malloc(n ? n : 1);
    size_t at;
    for (at = 0; at < n; at += chunk) {
        size_t k = n - at < chunk ? n - at : chunk;
        memcpy(out + at, pkg + at, k);
        pkg_name_overlay(p, at, out + at, k);
    }
    return out;
}

/* The same change made in a file (pkg_name_apply) and in a stream (pkg_name_plan_stream): the
 * served bytes are the file's, whatever the read size. */
static void stream_equals_file(const uint8_t *pkg, size_t n, const pkg_name_change_t *c, const char *label) {
    mem_t m = { pkg, n, 0, 0 };
    pkg_name_src_t src = { mem_read, &m, n };
    pkg_name_plan_t ps, pf;
    char err[600], ferr[600], warn[200];
    const char *path = fresh(pkg, n, "stream.pkg");
    int rs = pkg_name_plan_stream(&src, c, &ps, err, sizeof err);
    int rf = pkg_name_apply(path, c, &pf, warn, sizeof warn, ferr, sizeof ferr);
    CHECK(rs == rf);
    if (rs != rf) fprintf(stderr, "%s: stream %d (%s), file %d (%s)\n", label, rs, err, rf, ferr);
    if (rs == 0 && rf == 0) {
        static const size_t chunks[] = { 1u << 20, 65536, 4093, 7 };
        size_t fn, i;
        uint8_t *file = slurp(path, &fn);
        CHECK(fn == n && ps.npatches == pf.npatches && ps.len == n);
        CHECK(!strcmp(ps.name, pf.name) && !strcmp(ps.previous, pf.previous) && ps.changed == pf.changed);
        for (i = 0; i < sizeof chunks / sizeof chunks[0]; i++) {
            uint8_t *out;
            if (chunks[i] < 4093 && n > (64u << 20)) continue;
            out = served(pkg, n, &ps, chunks[i]);
            CHECK(fn == n && memcmp(out, file, n) == 0);
            if (fn != n || memcmp(out, file, n) != 0) fprintf(stderr, "%s: served bytes differ (chunk %zu)\n", label, chunks[i]);
            free(out);
        }
        free(file);
    }
    if (rs == 0) pkg_name_plan_free(&ps);
    if (rf == 0) pkg_name_plan_free(&pf);
}

static void test_stream(const uint8_t *pkg, size_t n) {
    pkg_name_change_t c;
    const char *keys[2] = { "ja-JP", "fr-FR" }, *vals[2] = { "テスト2", "Exemple" };
    pkg_name_plan_t p;
    char err[600];

    c = one("Rise of the Example", 0);
    stream_equals_file(pkg, n, &c, "shorter");
    c = one(MARKED "d", 0);
    stream_equals_file(pkg, n, &c, "longer");
    c = one("Un autre nom", 1);
    stream_equals_file(pkg, n, &c, "every language");
    memset(&c, 0, sizeof c);
    c.n = 2;
    c.keys = keys;
    c.names = vals;
    stream_equals_file(pkg, n, &c, "per language");
    c = one(MARKED, 0);
    stream_equals_file(pkg, n, &c, "the same name");
    c = one("名前が長すぎる名前が長すぎる名前が長すぎる名前が長すぎる名前が長すぎる名前が長すぎる名前が長すぎる名前が長すぎる", 0);
    stream_equals_file(pkg, n, &c, "too long");

    /* the same name: nothing to lay over */
    {
        mem_t m = { pkg, n, 0, 0 };
        pkg_name_src_t src = { mem_read, &m, n };
        c = one(MARKED, 0);
        CHECK(pkg_name_plan_stream(&src, &c, &p, err, sizeof err) == 0 && p.npatches == 0 && p.changed == 0);
        pkg_name_plan_free(&p);
    }
    /* a share that stops answering at any read: an error with nothing planned (nothing to free), or,
     * when the read was one the check can do without, the same plan as with every read */
    {
        int at, total, want;
        mem_t m = { pkg, n, 0, 0 };
        pkg_name_src_t src = { mem_read, &m, n };
        c = one("Rise of the Example", 0);
        CHECK(pkg_name_plan_stream(&src, &c, &p, err, sizeof err) == 0);
        want = p.npatches;
        pkg_name_plan_free(&p);
        total = m.reads;
        CHECK(total > 2 && want > 0);
        for (at = 1; at <= total; at++) {
            int rc;
            m.reads = 0;
            m.fail_at = at;
            rc = pkg_name_plan_stream(&src, &c, &p, err, sizeof err);
            if (rc != 0) CHECK(p.npatches == 0 && p.patches == NULL);
            else {
                uint8_t *a, *b;
                m.fail_at = 0;
                a = served(pkg, n, &p, 1u << 20);
                {
                    pkg_name_plan_t q;
                    CHECK(pkg_name_plan_stream(&src, &c, &q, err, sizeof err) == 0);
                    b = served(pkg, n, &q, 1u << 20);
                    pkg_name_plan_free(&q);
                }
                CHECK(p.npatches == want && memcmp(a, b, n) == 0);
                free(a);
                free(b);
                pkg_name_plan_free(&p);
            }
        }
    }
    /* a package the share holds shorter than it says: refused, not served wrong */
    {
        mem_t m = { pkg, n - 1, 0, 0 };
        pkg_name_src_t src = { mem_read, &m, n };
        c = one("Rise of the Example", 0);
        CHECK(pkg_name_plan_stream(&src, &c, &p, err, sizeof err) != 0);
    }
}

static void test_package(const uint8_t *pkg, size_t n) {
    pkg_names_t *nm = calloc(1, sizeof *nm);
    pkg_name_plan_t p;
    char err[600], warn[200], title[300];
    const char *path;
    uint8_t *before, *after;
    size_t bn, an;
    char *x;
    int rc;

    /* what it holds */
    path = fresh(pkg, n, "read.pkg");
    rc = names_of(path, nm, err, sizeof err);
    CHECK(rc == 0);
    if (rc != 0) {
        fprintf(stderr, "read: %s\n", err);
        free(nm);
        return;
    }
    CHECK(!strcmp(nm->platform, "ps5"));
    CHECK(!strcmp(nm->content_id, CONTENT_ID));
    CHECK(!strcmp(nm->name, MARKED));
    CHECK(nm->refusal == NULL);
    if (nm->refusal) fprintf(stderr, "refused: %s %s\n", nm->refusal, nm->reason);
    CHECK(nm->other_names == 1);
    CHECK(nm->count == 4 && !strcmp(nm->entries[0].key, "en-US") && !strcmp(nm->entries[1].key, "fr-FR") &&
          !strcmp(nm->entries[2].key, "ja-JP") && !strcmp(nm->entries[3].key, ""));
    CHECK(nm->has_room && nm->room_default <= PKG_NAME_MAX_BYTES && nm->room_all <= nm->room_default);
    CHECK(nm->lang[2].used == strlen("テストゲーム") && nm->lang[2].max == PKG_NAME_MAX_BYTES);
    {
        char *js = malloc(1 << 17);
        int k = pkg_name_names_json(nm, js, 1 << 17);
        CHECK(k > 0 && strstr(js, "\"default_language\":\"en-US\"") && strstr(js, "\"refusal\":null") &&
              strstr(js, "\"max_bytes\":127") && strstr(js, "\"shared\":"));
        free(js);
    }

    /* a shorter name, in place */
    before = slurp(path, &bn);
    {
        pkg_name_change_t c = one("  Rise of the Example ", 0);
        rc = plan_of(path, &c, &p, err, sizeof err);
    }
    CHECK(rc == 0);
    if (rc == 0) {
        uint64_t bytes = 0;
        int i;
        CHECK(!strcmp(p.name, "Rise of the Example"));
        CHECK(!strcmp(p.previous, MARKED) && p.changed == 3);
        CHECK(p.npatches > 0);
        for (i = 0; i < p.npatches; i++) bytes += p.patches[i].len;
        CHECK(bytes < 64 * 1024);
        after = slurp(path, &an);
        CHECK(an == bn && !memcmp(before, after, bn)); /* a plan writes nothing */
        free(after);
        pkg_name_plan_free(&p);
    } else fprintf(stderr, "plan: %s\n", err);
    {
        pkg_name_change_t c = one("  Rise of the Example ", 0);
        char jp[1100];
        rc = pkg_name_apply(path, &c, &p, warn, sizeof warn, err, sizeof err);
        CHECK(rc == 0 && !warn[0]);
        if (rc) fprintf(stderr, "apply: %s\n", err);
        pkg_name_journal_path(path, jp, sizeof jp);
        CHECK(access(jp, F_OK) != 0); /* the journal is gone */
    }
    if (rc == 0) {
        char *js = malloc(1 << 16);
        CHECK(check_of(path, &p, err, sizeof err) == 0);
        after = slurp(path, &an);
        CHECK(only_the_patches(before, bn, after, an, &p));
        free(after);
        CHECK(pkg_name_plan_json(&p, NULL, js, 1 << 16) > 0 && strstr(js, "\"changed\":3") &&
              strstr(js, "\"previous\":\"" MARKED "\""));
        free(js);
        pkg_name_plan_free(&p);
        CHECK(names_of(path, nm, err, sizeof err) == 0 && nm->refusal == NULL);
        CHECK(!strcmp(nm->name, "Rise of the Example"));
        CHECK(!strcmp(nm->entries[0].name, "Rise of the Example") && !strcmp(nm->entries[1].name, "Rise of the Example") &&
              !strcmp(nm->entries[2].name, "テストゲーム") && !strcmp(nm->entries[3].name, "Rise of the Example"));
        preview_title(path, title, sizeof title);
        CHECK(!strcmp(title, "Rise of the Example"));
        x = manifest_of(path);
        if (x) {
            CHECK(strstr(x, "<titleName>Rise of the Example</titleName>") != NULL);
            CHECK(strstr(x, MARKED) == NULL);
            free(x);
        }
    }
    free(before);

    /* longer, in every language, with characters that are escaped */
    {
        const char *name = "Rise of the Example: \"Final\" & <Best> ゲーム";
        pkg_name_change_t c = one(name, 1);
        before = slurp(path, &bn);
        rc = pkg_name_apply(path, &c, &p, warn, sizeof warn, err, sizeof err);
        CHECK(rc == 0);
        if (rc) fprintf(stderr, "apply long: %s\n", err);
        if (rc == 0) {
            CHECK(p.changed == 4);
            after = slurp(path, &an);
            CHECK(only_the_patches(before, bn, after, an, &p));
            free(after);
            pkg_name_plan_free(&p);
            CHECK(names_of(path, nm, err, sizeof err) == 0 && !strcmp(nm->name, name) && nm->other_names == 0);
            preview_title(path, title, sizeof title);
            CHECK(!strcmp(title, name));
            x = manifest_of(path);
            if (x) {
                CHECK(strstr(x, "<titleName>Rise of the Example: &quot;Final&quot; &amp; &lt;Best&gt; ゲーム</titleName>") !=
                      NULL);
                free(x);
            }
        }
        free(before);
        /* and back to a short one */
        c = one("Example", 1);
        rc = pkg_name_apply(path, &c, &p, warn, sizeof warn, err, sizeof err);
        CHECK(rc == 0 && !strcmp(p.previous, name));
        pkg_name_plan_free(&p);
        CHECK(names_of(path, nm, err, sizeof err) == 0 && !strcmp(nm->name, "Example") && nm->refusal == NULL);
    }

    /* a name that does not fit: refused, and nothing written */
    {
        char big[200];
        pkg_name_change_t c;
        memset(big, 'z', 127);
        big[127] = '\0';
        c = one(big, 1);
        before = slurp(path, &bn);
        rc = pkg_name_apply(path, &c, &p, warn, sizeof warn, err, sizeof err);
        CHECK(rc == PKG_NAME_ERR_REFUSED && strstr(err, "too long for this package"));
        after = slurp(path, &an);
        CHECK(an == bn && !memcmp(before, after, bn));
        free(before);
        free(after);
    }

    /* the name it already has plans nothing */
    {
        pkg_name_change_t c = one("Example", 0);
        rc = plan_of(path, &c, &p, err, sizeof err);
        CHECK(rc == 0 && p.changed == 0 && p.npatches == 0);
        CHECK(check_of(path, &p, err, sizeof err) == 0);
        pkg_name_plan_free(&p);
    }

    /* names by language: only those change; a language can't be added or named twice */
    {
        path = fresh(pkg, n, "each.pkg");
        const char *keys[2] = { "ja-JP", "fr-FR" }, *vals[2] = { "テスト2", "Exemple" };
        pkg_name_change_t c;
        memset(&c, 0, sizeof c);
        c.n = 2;
        c.keys = keys;
        c.names = vals;
        before = slurp(path, &bn);
        rc = pkg_name_apply(path, &c, &p, warn, sizeof warn, err, sizeof err);
        CHECK(rc == 0 && p.changed == 2 && !strcmp(p.name, MARKED));
        if (rc) fprintf(stderr, "each: %s\n", err);
        pkg_name_plan_free(&p);
        CHECK(names_of(path, nm, err, sizeof err) == 0 && !strcmp(nm->entries[0].name, MARKED) &&
              !strcmp(nm->entries[1].name, "Exemple") && !strcmp(nm->entries[2].name, "テスト2") &&
              !strcmp(nm->entries[3].name, MARKED));
        free(before);
        keys[0] = "de-DE";
        rc = plan_of(path, &c, &p, err, sizeof err);
        CHECK(rc == PKG_NAME_ERR_REFUSED && strstr(err, "can't be added"));
        keys[0] = "fr-FR";
        rc = plan_of(path, &c, &p, err, sizeof err);
        CHECK(rc == PKG_NAME_ERR_REFUSED && strstr(err, "named twice"));
        keys[0] = "";
        vals[0] = " ";
        rc = plan_of(path, &c, &p, err, sizeof err);
        CHECK(rc == PKG_NAME_ERR_REFUSED && strstr(err, "outside any language") && strstr(err, "empty"));
    }

    /* an official package */
    {
        uint8_t *b = malloc(n);
        pkg_name_change_t c = one("Anything", 0);
        memcpy(b, pkg, n);
        b[5] = 0x80;
        path = fresh(b, n, "retail.pkg");
        CHECK(names_of(path, nm, err, sizeof err) == 0 && nm->refusal && !strcmp(nm->refusal, "retail") &&
              strstr(nm->reason, "official package") && !nm->has_room);
        rc = pkg_name_apply(path, &c, &p, warn, sizeof warn, err, sizeof err);
        CHECK(rc == PKG_NAME_ERR_REFUSED && strstr(err, "publisher's signature"));
        after = slurp(path, &an);
        CHECK(an == n && !memcmp(after, b, n));
        free(after);
        free(b);
    }

    /* digests that do not hold, and a wrong block checksum */
    {
        uint64_t cnt = le64(pkg + 0x58);
        loaded_t L;
        uint64_t param_at = 0;
        pkg_name_src_t fsrc;
        int fd;
        path = fresh(pkg, n, "damaged.pkg");
        fd = open(path, O_RDONLY);
        if (fd_src(&fd, &fsrc) == 0 && load(&fsrc, &L, err, sizeof err) == 0) {
            const ent_t *e = cnt_entry(&L.cnt, ID_PARAM_JSON);
            param_at = e ? cnt + e->off + 10 : 0;
            loaded_free(&L);
        }
        close(fd);
        CHECK(param_at != 0);
        {
            uint64_t at[3] = { cnt + 0x160, cnt + 0xFE0, param_at };
            int i;
            for (i = 0; i < 3; i++) {
                uint8_t *b = malloc(n);
                pkg_name_change_t c = one("Anything", 0);
                memcpy(b, pkg, n);
                b[at[i]] ^= 1;
                path = fresh(b, n, "damaged.pkg");
                CHECK(names_of(path, nm, err, sizeof err) == 0 && nm->refusal && !strcmp(nm->refusal, "unsupported") &&
                      strstr(nm->reason, "does not hold"));
                CHECK(plan_of(path, &c, &p, err, sizeof err) == PKG_NAME_ERR_REFUSED);
                free(b);
            }
        }
        {
            si_t si;
            uint8_t *b = malloc(n);
            pkg_name_change_t c = one("Anything", 0);
            memcpy(b, pkg, n);
            path = fresh(b, n, "crc.pkg");
            fd = open(path, O_RDONLY);
            rc = fd_src(&fd, &fsrc) == 0 ? si_read(&fsrc, n, &si, err, sizeof err) : -1;
            close(fd);
            CHECK(rc == 1 && si.crc.ok);
            if (rc == 1 && si.crc.ok) {
                b[si.crc.offset + (cnt / BLOCK) * 4] ^= 1;
                path = fresh(b, n, "crc.pkg");
                CHECK(names_of(path, nm, err, sizeof err) == 0 && nm->refusal == NULL);
                CHECK(plan_of(path, &c, &p, err, sizeof err) == PKG_NAME_ERR_REFUSED && strstr(err, "block checksums"));
            }
            free(b);
        }
    }

    /* a change written in part does not check out */
    {
        pkg_name_change_t c = one("Example", 0);
        pkg_name_plan_t whole;
        int skip;
        path = fresh(pkg, n, "part.pkg");
        rc = plan_of(path, &c, &whole, err, sizeof err);
        CHECK(rc == 0 && whole.npatches >= 3);
        for (skip = 0; rc == 0 && skip < whole.npatches; skip++) {
            path = fresh(pkg, n, "part.pkg");
            apply_plain(path, &whole, skip);
            CHECK(check_of(path, &whole, err, sizeof err) == PKG_NAME_ERR_REFUSED && strstr(err, "does not check out"));
        }
        path = fresh(pkg, n, "part.pkg");
        apply_plain(path, &whole, -1);
        CHECK(check_of(path, &whole, err, sizeof err) == 0);
        pkg_name_plan_free(&whole);
    }

    /* a rename a crash cut off is put back from its journal; a torn journal is dropped */
    {
        pkg_name_change_t c = one("Crash", 0);
        char jp[1100];
        int fd, restored = 0;
        path = fresh(pkg, n, "crash.pkg");
        fd = open(path, O_RDWR);
        rc = pkg_name_plan(fd, &c, &p, err, sizeof err);
        CHECK(rc == 0);
        pkg_name_journal_path(path, jp, sizeof jp);
        CHECK(write_journal(jp, fd, &p, err, sizeof err) == 0);
        (void)wr(fd, p.patches[0].offset, p.patches[0].data, p.patches[0].len); /* then the power went */
        close(fd);
        pkg_name_plan_free(&p);
        CHECK(pkg_name_settle(path, &restored, err, sizeof err) == 0 && restored);
        after = slurp(path, &an);
        CHECK(an == n && !memcmp(after, pkg, n));
        free(after);
        CHECK(access(jp, F_OK) != 0);
        /* reading it settles it too */
        fd = open(path, O_RDWR);
        rc = pkg_name_plan(fd, &c, &p, err, sizeof err);
        CHECK(write_journal(jp, fd, &p, err, sizeof err) == 0);
        (void)wr(fd, p.patches[1].offset, p.patches[1].data, p.patches[1].len);
        close(fd);
        pkg_name_plan_free(&p);
        CHECK(pkg_name_apply(path, &c, &p, warn, sizeof warn, err, sizeof err) == 0);
        pkg_name_plan_free(&p);
        CHECK(names_of(path, nm, err, sizeof err) == 0 && !strcmp(nm->name, "Crash"));
        /* torn: the package is left alone */
        before = slurp(path, &bn);
        spill(jp, (const uint8_t *)"P5UNDO01garbage", 15);
        CHECK(pkg_name_settle(path, &restored, err, sizeof err) == 0 && !restored && access(jp, F_OK) != 0);
        after = slurp(path, &an);
        CHECK(an == bn && !memcmp(after, before, bn));
        free(after);
        free(before);
    }

    /* the same bytes as the engine's rename (ps5upload_fpkg::pkg_name, via the engine's
     * /api/pkg/name on a copy of this fixture, 2026-12-06): SHA3-256 of the whole renamed file */
    {
        pkg_name_change_t c = one("Rise: \"Final\" & <Best> ゲーム longer name here", 0);
        uint8_t d[32];
        char h[65];
        path = fresh(pkg, n, "engine.pkg");
        CHECK(pkg_name_apply(path, &c, &p, warn, sizeof warn, err, sizeof err) == 0 && p.changed == 3);
        pkg_name_plan_free(&p);
        after = slurp(path, &an);
        pkg_name_sha3(after, an, d);
        hex(d, 32, h);
        CHECK(!strcmp(h, "e55764ba793992ea4c9f69b788d6813e5d4fbb73316f6cc0824de73d791ba630"));
        free(after);
    }

    /* what is not a package, a delta update, a PS4 package */
    {
        path = fresh((const uint8_t *)"PK\x03\x04 not a package at all", 26, "x.pkg");
        CHECK(names_of(path, nm, err, sizeof err) == PKG_NAME_ERR_READ && strstr(err, "not a PS4 or PS5 package"));
        {
            uint8_t lih[68] = { 0x7F, 'L', 'I', 'H' };
            path = fresh(lih, sizeof lih, "delta.pkg");
            CHECK(names_of(path, nm, err, sizeof err) == 0 && nm->refusal && !strcmp(nm->refusal, "patch") && !nm->has_room);
        }
        {
            uint8_t cnt[68] = { 0x7F, 'C', 'N', 'T' };
            path = fresh(cnt, sizeof cnt, "ps4.pkg");
            CHECK(names_of(path, nm, err, sizeof err) == PKG_NAME_ERR_READ && err[0]); /* only a start */
        }
    }
    free(nm);
}

/* A PS4 package (#1170): the engine's own fixture, engine/crates/ps5upload-fpkg/tests/fixtures/ps4. */
#define PS4_RENAMED "ce803d0ce39e2f6fbfd742adef4bb2a7b6711c3d9e89b0b508e21afae4116096"
static void test_ps4(const uint8_t *pkg, size_t n) {
    pkg_names_t *nm = calloc(1, sizeof *nm);
    char err[600], warn[200], h[65], title[300];
    uint8_t d[32], *after, *bad = malloc(n);
    size_t an, sfo, i;
    pkg_name_change_t c = one("Renamed \xE3\x82\xB2\xE3\x83\xBC\xE3\x83\xA0", 0);
    pkg_name_plan_t p;
    pkg_name_src_t src;
    mem_t m = { pkg, n, 0, 0 };
    const char *path = fresh(pkg, n, "ps4.pkg");
    src.read = mem_read;
    src.ctx = &m;
    src.len = n;
    pkg_name_sha256("abc", 3, d);
    hex(d, 32, h);
    CHECK(!strcmp(h, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"));
    CHECK(names_of(path, nm, err, sizeof err) == 0 && !nm->refusal && !strcmp(nm->platform, "ps4") &&
          !strcmp(nm->name, "Test PS4 Game") && nm->default_index == 0 && !strcmp(nm->entries[0].key, "TITLE"));
    CHECK(nm->has_room && nm->room_default == 47 && nm->lang[0].used == 13 && nm->lang[0].max == 47);
    /* The very bytes the engine writes (pkg_name/tests.rs the_helper_renames_a_ps4_package_alike). */
    CHECK(pkg_name_apply(path, &c, &p, warn, sizeof warn, err, sizeof err) == 0 && p.changed == 1 &&
          !strcmp(p.platform, "ps4"));
    after = slurp(path, &an);
    pkg_name_sha256(after, an, d);
    hex(d, 32, h);
    CHECK(!strcmp(h, PS4_RENAMED));
    CHECK(only_the_patches(pkg, n, after, an, &p));
    free(after);
    preview_title(path, title, sizeof title);
    CHECK(!strcmp(title, c.name));
    CHECK(names_of(path, nm, err, sizeof err) == 0 && !nm->refusal && !strcmp(nm->name, c.name));
    /* written in part, it does not check out */
    for (i = 0; i < (size_t)p.npatches; i++) {
        path = fresh(pkg, n, "ps4-part.pkg");
        apply_plain(path, &p, (int)i);
        CHECK(check_of(path, &p, err, sizeof err) != 0);
    }
    pkg_name_plan_free(&p);
    /* as a share serves it */
    CHECK(pkg_name_plan_stream(&src, &c, &p, err, sizeof err) == 0 && p.npatches > 0);
    memcpy(bad, pkg, n);
    pkg_name_overlay(&p, 0, bad, n);
    pkg_name_sha256(bad, n, d);
    hex(d, 32, h);
    CHECK(!strcmp(h, PS4_RENAMED));
    pkg_name_plan_free(&p);
    /* too long for its string; the name it has */
    c = one("123456789 123456789 123456789 123456789 12345678", 0);
    CHECK(pkg_name_plan_src(&src, &c, &p, err, sizeof err) == PKG_NAME_ERR_REFUSED && strstr(err, "too long"));
    c = one("Test PS4 Game", 0);
    CHECK(pkg_name_plan_src(&src, &c, &p, err, sizeof err) == 0 && p.npatches == 0);
    pkg_name_plan_free(&p);
    /* an official one (its image does not open), and one whose digests do not hold */
    m.b = bad;
    memcpy(bad, pkg, n);
    bad[be64(pkg + 0x410) + 0x380] ^= 1;
    CHECK(pkg_name_read_src(&src, nm, err, sizeof err) == 0 && nm->refusal && !strcmp(nm->refusal, "retail") &&
          !nm->has_room);
    CHECK(pkg_name_plan_src(&src, &c, &p, err, sizeof err) == PKG_NAME_ERR_REFUSED && strstr(err, "not a fake package"));
    memcpy(bad, pkg, n);
    bad[0x160] ^= 1;
    CHECK(pkg_name_read_src(&src, nm, err, sizeof err) == 0 && nm->refusal && !strcmp(nm->refusal, "unsupported") &&
          strstr(nm->reason, "the body digest"));
    /* a damaged param.sfo or entry table is refused or read, never read out of bounds */
    for (sfo = 0x2000; sfo + 4 < n && memcmp(pkg + sfo, "\0PSF", 4); sfo++) {
    }
    CHECK(sfo + 4 < n);
    memcpy(bad, pkg, n);
    for (i = 0; i < 400; i++) {
        size_t at = i < 200 ? sfo + i : 0x10 + (i * 37) % 0x400;
        bad[at] ^= (uint8_t)(i % 2 ? 0xFF : 0x80);
        (void)pkg_name_read_src(&src, nm, err, sizeof err);
        bad[at] = pkg[at];
    }
    free(bad);
    free(nm);
}

int main(int argc, char **argv) {
    uint8_t *pkg;
    size_t n;
    if (argc == 3 && !strcmp(argv[1], "--names")) {
        pkg_names_t *nm = calloc(1, sizeof *nm);
        char err[400], *js = malloc(1 << 17);
        if (names_of(argv[2], nm, err, sizeof err) != 0) {
            fprintf(stderr, "%s\n", err);
            return 1;
        }
        pkg_name_names_json(nm, js, 1 << 17);
        printf("%s\n", js);
        return 0;
    }
    if (argc == 4 && !strcmp(argv[1], "--rename")) {
        pkg_name_plan_t p;
        char err[600], warn[200], *js = malloc(1 << 16);
        pkg_name_change_t c = one(argv[3], 0);
        if (pkg_name_apply(argv[2], &c, &p, warn, sizeof warn, err, sizeof err) != 0) {
            fprintf(stderr, "%s\n", err);
            return 1;
        }
        pkg_name_plan_json(&p, warn, js, 1 << 16);
        printf("%s\n", js);
        return 0;
    }
    if (argc != 3) {
        fprintf(stderr, "usage: %s <fixture.pkg> <ps4-fixture.pkg> | --names <pkg> | --rename <pkg> <name>\n", argv[0]);
        return 2;
    }
    test_vectors();
    test_clean_name();
    test_param();
    test_manifest();
    pkg = slurp(argv[1], &n);
    if (!pkg) {
        fprintf(stderr, "no fixture at %s\n", argv[1]);
        return 2;
    }
    snprintf(g_dir, sizeof g_dir, "%s.d", argv[1]);
    mkdir(g_dir, 0755);
    test_package(pkg, n);
    test_stream(pkg, n);
    free(pkg);
    pkg = slurp(argv[2], &n);
    if (!pkg) {
        fprintf(stderr, "no fixture at %s\n", argv[2]);
        return 2;
    }
    test_ps4(pkg, n);
    free(pkg);
    if (failures) {
        fprintf(stderr, "%d failure(s)\n", failures);
        return 1;
    }
    printf("pkg_name selftest: all passed\n");
    return 0;
}
