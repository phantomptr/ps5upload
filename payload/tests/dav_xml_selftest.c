/* Host self-test for the WebDAV listing parser (payload/smb/dav_xml.c): the desktop app's answers
 * (Nextcloud with prefixes and absolute hrefs, no prefix with upper-case tags, a 20,000-entry
 * listing in linear time), namespaces (default, prefixed, other namespaces skipped, redeclared
 * prefixes), entities and CDATA, propstat status, byte-at-a-time feeding, path encoding, dates, and
 * a fuzz loop over mutated answers. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "dav_xml.h"

static int failures;

#define CHECK(cond)                                                                                    \
    do {                                                                                               \
        if (!(cond)) {                                                                                 \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);                            \
            failures++;                                                                                \
        }                                                                                              \
    } while (0)

#define MAXI 8
typedef struct {
    dav_item_t it[MAXI];
    int n;
    int total;
    uint64_t last_size;
    char p7[64];
} got_t;

static int take(void *arg, const dav_item_t *it) {
    got_t *g = arg;
    if (g->n < MAXI) g->it[g->n++] = *it;
    if (g->total == 7) snprintf(g->p7, sizeof g->p7, "%s", it->path);
    g->total++;
    g->last_size = it->size;
    return 0;
}

/* Parses `xml` fed `step` bytes at a time (0 = all at once). The feed result, end checked. */
static int parse(const char *xml, size_t step, got_t *g) {
    dav_xml_t *p = malloc(sizeof *p);
    size_t n = strlen(xml), at = 0;
    int rc = 0;
    memset(g, 0, sizeof *g);
    dav_xml_init(p, take, g);
    if (!step) step = n;
    while (at < n && rc == 0) {
        size_t k = n - at < step ? n - at : step;
        rc = dav_xml_feed(p, xml + at, k);
        at += k;
    }
    if (rc == 0) rc = dav_xml_end(p);
    free(p);
    return rc;
}

static const char NEXTCLOUD[] =
    "<?xml version=\"1.0\"?>\n"
    "<d:multistatus xmlns:d=\"DAV:\" xmlns:s=\"http://sabredav.org/ns\" xmlns:oc=\"http://owncloud.org/ns\">\n"
    " <d:response>\n"
    "  <d:href>/remote.php/dav/files/me/games/</d:href>\n"
    "  <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype><d:getlastmodified>Sat, 11 Oct 2026 "
    "09:00:00 GMT</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>\n"
    "  <d:propstat><d:prop><d:getcontentlength/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>\n"
    " </d:response>\n"
    " <d:response>\n"
    "  <d:href>/remote.php/dav/files/me/games/Jak%20X/</d:href>\n"
    "  <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 "
    "OK</d:status></d:propstat>\n"
    " </d:response>\n"
    " <d:response>\n"
    "  <d:href>http://nas/remote.php/dav/files/me/games/game%20&amp;%20more.pkg</d:href>\n"
    "  <d:propstat><d:prop><d:resourcetype/><d:getcontentlength>12345</d:getcontentlength><d:getlastmodified>Thu, "
    "01 Jan 1970 00:00:10 GMT</d:getlastmodified><oc:size>999</oc:size></d:prop><d:status>HTTP/1.1 200 "
    "OK</d:status></d:propstat>\n"
    " </d:response>\n"
    "</d:multistatus>";

static void test_nextcloud(void) {
    got_t g;
    size_t step;
    int64_t t;
    CHECK(dav_http_date("Sat, 11 Oct 2026 09:00:00 GMT", &t) == 0 && t == 1791709200);
    for (step = 0; step < 4; step++) { /* all at once, then 1, 2 and 3 bytes at a time */
        CHECK(parse(NEXTCLOUD, step, &g) == 0);
        CHECK(g.n == 3);
        if (g.n != 3) continue;
        CHECK(!strcmp(g.it[0].path, "/remote.php/dav/files/me/games") && g.it[0].is_dir);
        CHECK(g.it[0].mtime == 1791709200 && !g.it[0].has_size);
        CHECK(!strcmp(g.it[1].path, "/remote.php/dav/files/me/games/Jak X") && g.it[1].is_dir);
        CHECK(!strcmp(g.it[2].path, "/remote.php/dav/files/me/games/game & more.pkg"));
        CHECK(!g.it[2].is_dir && g.it[2].has_size && g.it[2].size == 12345 && g.it[2].mtime == 10);
    }
}

static void test_plain_and_namespaces(void) {
    got_t g;
    /* no prefix, upper-case tags, a self-closing resourcetype */
    CHECK(parse("<multistatus xmlns=\"DAV:\"><RESPONSE><HREF>/x/y.bin</HREF><propstat><prop><RESOURCETYPE/>"
                "<getcontentlength>7</getcontentlength></prop></propstat></RESPONSE></multistatus>",
                0, &g) == 0);
    CHECK(g.n == 1 && !strcmp(g.it[0].path, "/x/y.bin") && !g.it[0].is_dir && g.it[0].size == 7);
    /* no namespace declared at all (read), and a DAV prefix named something else */
    CHECK(parse("<multistatus><response><href>/a/</href></response></multistatus>", 0, &g) == 0);
    CHECK(g.n == 1 && !strcmp(g.it[0].path, "/a") && g.it[0].is_dir);
    CHECK(parse("<lp1:multistatus xmlns:lp1=\"DAV:\"><lp1:response><lp1:href>/z</lp1:href><lp1:propstat><lp1:prop>"
                "<lp1:getcontentlength>5</lp1:getcontentlength></lp1:prop></lp1:propstat></lp1:response>"
                "</lp1:multistatus>",
                0, &g) == 0);
    CHECK(g.n == 1 && g.it[0].size == 5);
    /* an element of another namespace with a DAV-looking name is not read; a prefix redeclared to DAV:
     * inside is */
    CHECK(parse("<D:multistatus xmlns:D=\"DAV:\" xmlns:x=\"urn:x\"><D:response><D:href>/q</D:href><D:propstat>"
                "<D:prop><x:getcontentlength>9</x:getcontentlength><x:getlastmodified xmlns:x=\"DAV:\">Thu, 01 Jan "
                "1970 00:00:20 GMT</x:getlastmodified></D:prop></D:propstat></D:response></D:multistatus>",
                0, &g) == 0);
    CHECK(g.n == 1 && !g.it[0].has_size && g.it[0].mtime == 20);
    /* a default namespace that is not DAV: hides unprefixed elements */
    CHECK(parse("<multistatus xmlns=\"urn:other\"><response><href>/no</href></response></multistatus>", 0, &g) == 0);
    CHECK(g.n == 0);
    /* entities, CDATA, character references, quota */
    CHECK(parse("<D:multistatus xmlns:D=\"DAV:\"><D:response><D:href><![CDATA[/a&b]]>%20&#x63;&lt;</D:href>"
                "<D:propstat><D:prop><D:quota-available-bytes>1000</D:quota-available-bytes></D:prop>"
                "<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>",
                0, &g) == 0);
    CHECK(g.n == 1 && !strcmp(g.it[0].path, "/a&b c<") && g.it[0].has_quota && g.it[0].quota_avail == 1000);
    /* not XML, a DOCTYPE, a NUL byte */
    CHECK(parse("<html><body>Not found</body>", 0, &g) == -1);
    CHECK(parse("<a></b>", 0, &g) == -1);
    {
        dav_xml_t *p = malloc(sizeof *p);
        dav_xml_init(p, take, &g);
        CHECK(dav_xml_feed(p, "<a>\0</a>", 8) == -1);
        free(p);
    }
}

static void test_big(void) {
    size_t cap = 20000 * 300 + 100, o = 0;
    char *xml = malloc(cap);
    got_t g;
    clock_t t0;
    double secs;
    int i;
    o += (size_t)snprintf(xml + o, cap - o, "<D:multistatus xmlns:D=\"DAV:\">");
    for (i = 0; i < 20000; i++)
        o += (size_t)snprintf(xml + o, cap - o,
                              "<D:response><D:href>/dav/Folder/File%%20%05d.BIN</D:href><D:propstat><D:prop>"
                              "<D:getcontentlength>%d</D:getcontentlength><D:resourcetype/>"
                              "<D:getlastmodified>Sat, 11 Oct 2026 09:00:00 GMT</D:getlastmodified>"
                              "</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>",
                              i, i);
    o += (size_t)snprintf(xml + o, cap - o, "</D:multistatus>");
    t0 = clock();
    CHECK(parse(xml, 4096, &g) == 0);
    secs = (double)(clock() - t0) / CLOCKS_PER_SEC;
    CHECK(g.total == 20000);
    CHECK(!strcmp(g.p7, "/dav/Folder/File 00007.BIN"));
    CHECK(g.last_size == 19999);
    CHECK(secs < 5.0);
    printf("  20,000-entry listing (%zu bytes) parsed in %.3f s\n", o, secs);
    free(xml);
}

static void test_paths(void) {
    char out[256];
    int dir;
    CHECK(dav_encode_path("/games/Jak X/a&b.pkg", out, sizeof out) > 0 && !strcmp(out, "/games/Jak%20X/a%26b.pkg"));
    CHECK(dav_encode_path("x", out, sizeof out) > 0 && !strcmp(out, "/x"));
    CHECK(dav_encode_path("/\xc3\xa9", out, sizeof out) > 0 && !strcmp(out, "/%C3%A9"));
    CHECK(dav_encode_path("/abcdef", out, 5) == -1);
    CHECK(dav_href_path("/games/Jak%20X/a%26b.pkg", 24, out, sizeof out, &dir) == 0 &&
          !strcmp(out, "/games/Jak X/a&b.pkg") && !dir);
    CHECK(dav_href_path("100%", 4, out, sizeof out, &dir) == 0 && !strcmp(out, "/100%"));
    CHECK(dav_href_path("https://nas:5006/dav/x/?q=1", 27, out, sizeof out, &dir) == 0 && !strcmp(out, "/dav/x") &&
          dir);
    CHECK(dav_href_path("http://nas", 10, out, sizeof out, &dir) == 0 && !strcmp(out, "") && dir);
    CHECK(dav_href_path("/", 1, out, sizeof out, &dir) == 0 && !strcmp(out, "") && dir);
    CHECK(dav_href_path("/a%00b", 6, out, sizeof out, &dir) == -1);
    CHECK(dav_href_path("//a//b/", 7, out, sizeof out, &dir) == 0 && !strcmp(out, "/a/b") && dir);
    {
        int64_t t;
        CHECK(dav_http_date("Thu, 01 Jan 1970 00:00:00 GMT", &t) == 0 && t == 0);
        CHECK(dav_http_date("nonsense", &t) == -1);
        CHECK(dav_http_date("Thu, 32 Jan 1970 00:00:00 GMT", &t) == -1);
    }
}

static uint32_t g_rng = 99;
static uint32_t rnd(void) {
    g_rng ^= g_rng << 13;
    g_rng ^= g_rng >> 17;
    g_rng ^= g_rng << 5;
    return g_rng;
}

static void fuzz(unsigned n) {
    size_t base = strlen(NEXTCLOUD);
    char *buf = malloc(base + 64);
    unsigned i;
    for (i = 0; i < n; i++) {
        dav_xml_t *p = malloc(sizeof *p);
        got_t g;
        size_t len = base, k, at = 0;
        unsigned m = rnd() % 8 + 1;
        memcpy(buf, NEXTCLOUD, base);
        for (k = 0; k < m; k++) {
            size_t pos = rnd() % len;
            switch (rnd() % 4) {
            case 0: buf[pos] = (char)(rnd() % 256); break;
            case 1: buf[pos] = "<>/:=\"&;%"[rnd() % 9]; break;
            case 2:
                if (len > 2) {
                    memmove(buf + pos, buf + pos + 1, len - pos - 1);
                    len--;
                }
                break;
            default:
                if (len + 1 < base + 64) {
                    memmove(buf + pos + 1, buf + pos, len - pos);
                    buf[pos] = "<>dD:x"[rnd() % 6];
                    len++;
                }
                break;
            }
        }
        memset(&g, 0, sizeof g);
        dav_xml_init(p, take, &g);
        while (at < len) {
            size_t step = rnd() % 64 + 1;
            if (step > len - at) step = len - at;
            if (dav_xml_feed(p, buf + at, step) != 0) break;
            at += step;
        }
        (void)dav_xml_end(p);
        for (k = 0; k < (size_t)g.n; k++) CHECK(strlen(g.it[k].path) < DAV_PATH_MAX);
        free(p);
    }
    free(buf);
}

int main(void) {
    test_nextcloud();
    test_plain_and_namespaces();
    test_big();
    test_paths();
    fuzz(30000);
    if (failures) {
        fprintf(stderr, "dav_xml self-test: %d failure(s)\n", failures);
        return 1;
    }
    printf("dav_xml self-test: all checks passed (30000 fuzz cases)\n");
    return 0;
}
