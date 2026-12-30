/* Host-only tests for WebDAV redirect URL resolution.  This exercises the
 * pure dav_url.c module without a network, TLS, or daemon dependencies. */
#include <stdio.h>
#include <string.h>

#include "dav_url.h"

static int failures;

#define CHECK(c)                                                                                       \
    do {                                                                                               \
        if (!(c)) {                                                                                    \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #c);                             \
            failures++;                                                                                \
        }                                                                                              \
    } while (0)

static const char rfc_base_target[] = "/b/c/d;p?q";

static void check_url(const dav_url_t *u, int https, unsigned port, const char *host, const char *target) {
    CHECK(u->origin.https == https);
    CHECK(u->origin.port == (uint16_t)port);
    CHECK(!strcmp(u->origin.host, host));
    if (strcmp(u->target, target))
        fprintf(stderr, "  target got=<%s> want=<%s>\n", u->target, target);
    CHECK(!strcmp(u->target, target));
}

static void rfc_case(const dav_url_t *base, const char *ref, const char *target) {
    dav_url_t out;
    int rc = dav_url_resolve(base, ref, &out);
    if (rc != 0 || strcmp(out.target, target)) {
        fprintf(stderr, "  ref <%s>: rc=%d target=<%s> want=<%s>\n", ref, rc, rc ? "" : out.target, target);
        failures++;
    }
    if (!rc) check_url(&out, 0, 80, "a", target);
}

static void bad_ref(const dav_url_t *base, const char *ref) {
    dav_url_t out;
    int rc = dav_url_resolve(base, ref, &out);
    if (rc == 0) {
        fprintf(stderr, "  malformed ref <%s> unexpectedly resolved to <%s>\n", ref, out.target);
        failures++;
    }
}

static unsigned rng_state = 0x50d0a7u;
static unsigned rnd(void) {
    rng_state ^= rng_state << 13;
    rng_state ^= rng_state >> 17;
    rng_state ^= rng_state << 5;
    return rng_state;
}

static void test_origins(void) {
    dav_origin_t o;
    dav_url_t u;
    char h[128], big[DAV_URL_MAX + 1];

    CHECK(!dav_origin_init(&o, 1, "WWW.Example.COM", 0));
    CHECK(o.https && o.port == 443 && !strcmp(o.host, "www.example.com"));
    CHECK(!dav_origin_host_header(&o, h, sizeof h) && !strcmp(h, "www.example.com"));
    CHECK(!dav_origin_init(&o, 0, "WWW.Example.COM", 8080));
    CHECK(!o.https && o.port == 8080);
    CHECK(!dav_origin_host_header(&o, h, sizeof h) && !strcmp(h, "www.example.com:8080"));
    CHECK(dav_origin_host_header(&o, h, 5) < 0);

    CHECK(!dav_origin_init(&o, 1, "[2001:DB8::1]", 0));
    CHECK(o.https && o.port == 443 && !strcmp(o.host, "2001:db8::1"));
    CHECK(!dav_origin_host_header(&o, h, sizeof h) && !strcmp(h, "[2001:db8::1]"));
    CHECK(!dav_origin_init(&o, 1, "[2001:DB8::1]", 8443));
    CHECK(!dav_origin_host_header(&o, h, sizeof h) && !strcmp(h, "[2001:db8::1]:8443"));
    CHECK(!dav_origin_init(&o, 0, "2001:DB8::2", 0));
    CHECK(!strcmp(o.host, "2001:db8::2"));
    CHECK(!dav_origin_host_header(&o, h, sizeof h) && !strcmp(h, "[2001:db8::2]"));

    CHECK(dav_origin_init(&o, 1, "", 0) < 0);
    CHECK(dav_origin_init(&o, 1, "a b", 0) < 0);
    CHECK(dav_origin_init(&o, 1, "user@host", 0) < 0);
    CHECK(dav_origin_init(&o, 1, "[::1", 0) < 0);
    CHECK(dav_origin_init(&o, 1, "[::1]x", 0) < 0);
    CHECK(dav_origin_init(&o, 1, "host:443", 0) < 0);
    CHECK(dav_origin_init(&o, 1, ":443", 0) < 0);
    CHECK(dav_origin_init(&o, 1, "bad/host", 0) < 0);
    CHECK(dav_origin_init(&o, 1, "bad\nhost", 0) < 0);

    CHECK(!dav_origin_init(&o, 0, "a", 0));
    CHECK(!dav_url_init(&u, &o, "/dav/root?x=a%2Fb"));
    CHECK(!strcmp(u.target, "/dav/root?x=a%2Fb"));
    CHECK(dav_url_init(&u, &o, "") < 0);
    CHECK(dav_url_init(&u, &o, "relative") < 0);
    CHECK(dav_url_init(&u, &o, "/bad target") < 0);
    CHECK(dav_url_init(&u, &o, "/bad#fragment") < 0);
    CHECK(dav_url_init(&u, &o, "/bad\npath") < 0);

    memset(big, '/', sizeof big);
    big[DAV_URL_MAX - 1] = '\0';
    CHECK(!dav_url_init(&u, &o, big)); /* 8,191 bytes + NUL fits */
    big[DAV_URL_MAX - 1] = '/';
    big[DAV_URL_MAX] = '\0';
    CHECK(dav_url_init(&u, &o, big) == DAV_URL_ETOOLONG);
}

static void test_rfc3986(void) {
    dav_origin_t origin;
    dav_url_t base, out, alias;
    static const struct {
        const char *ref, *target;
    } cases[] = {
        {"g", "/b/c/g"},
        {"./g", "/b/c/g"},
        {"g/", "/b/c/g/"},
        {"/g", "/g"},
        {"?y", "/b/c/d;p?y"},
        {"g?y", "/b/c/g?y"},
        {"#s", "/b/c/d;p?q"},
        {"g#s", "/b/c/g"},
        {"g?y#s", "/b/c/g?y"},
        {";x", "/b/c/;x"},
        {"g;x", "/b/c/g;x"},
        {"g;x?y#s", "/b/c/g;x?y"},
        {"", "/b/c/d;p?q"},
        {".", "/b/c/"},
        {"./", "/b/c/"},
        {"..", "/b/"},
        {"../", "/b/"},
        {"../g", "/b/g"},
        {"../..", "/"},
        {"../../", "/"},
        {"../../../g", "/g"},
        {"../../../../g", "/g"},
        {"/./g", "/g"},
        {"/../g", "/g"},
        {"g.", "/b/c/g."},
        {".g", "/b/c/.g"},
        {"g..", "/b/c/g.."},
        {"..g", "/b/c/..g"},
        {"./../g", "/b/g"},
        {"./g/.", "/b/c/g/"},
        {"g/./h", "/b/c/g/h"},
        {"g/../h", "/b/c/h"},
        {"g;x=1/./y", "/b/c/g;x=1/y"},
        {"g;x=1/../y", "/b/c/y"},
        {"g?y/./x", "/b/c/g?y/./x"},
        {"g?y/../x", "/b/c/g?y/../x"},
        {"g#s/./x", "/b/c/g"},
        {"g#s/../x", "/b/c/g"},
    };
    size_t i;

    CHECK(!dav_origin_init(&origin, 0, "a", 0));
    CHECK(!dav_url_init(&base, &origin, rfc_base_target));
    for (i = 0; i < sizeof cases / sizeof cases[0]; i++) rfc_case(&base, cases[i].ref, cases[i].target);

    CHECK(!dav_url_resolve(&base, "//g", &out));
    check_url(&out, 0, 80, "g", "/");
    CHECK(!dav_url_resolve(&base, "//g:8443/x", &out));
    check_url(&out, 0, 8443, "g", "/x");
    bad_ref(&base, "g:h");

    alias = base;
    CHECK(!dav_url_resolve(&alias, "../g?x=a%2Fb", &alias));
    check_url(&alias, 0, 80, "a", "/b/g?x=a%2Fb");
    CHECK(!dav_url_resolve(&alias, "..", &alias));
    check_url(&alias, 0, 80, "a", "/");

    /* A reference that does not resolve leaves `out` as it was, also when it is the base: the
     * resolving is done beside them (on the heap: a URL is 8 KiB, too much for a small stack). */
    alias = base;
    CHECK(dav_url_resolve(&alias, "ftp://host/x", &alias) == DAV_URL_EINVAL);
    check_url(&alias, 0, 80, "a", rfc_base_target);
    CHECK(dav_url_resolve(&alias, "http://a:0/", &alias) == DAV_URL_EINVAL);
    check_url(&alias, 0, 80, "a", rfc_base_target);
    memset(&out, 0x5a, sizeof out);
    CHECK(dav_url_resolve(&base, "//user@host/x", &out) == DAV_URL_EINVAL);
    CHECK((unsigned char)out.target[0] == 0x5a && (unsigned char)out.origin.host[0] == 0x5a);
    alias = base;
    CHECK(dav_url_redirect(&alias, 302, "ftp://host/x", &alias) == DAV_URL_REDIRECT_BAD);
    check_url(&alias, 0, 80, "a", rfc_base_target);
    CHECK(dav_url_redirect(&alias, 200, "/elsewhere", &alias) == DAV_URL_NOT_REDIRECT);
    check_url(&alias, 0, 80, "a", rfc_base_target);
}

static void test_signed_and_cross_origin(void) {
    const char *signed_rel =
        "next%20file%2Bok.bin?X-Amz-Signature=a%2fb%2Bc%3D%3d&Expires=1700000000"
        "&Path=%2Fa%2Fb&Empty=&token=a+b&slash=%2F%2F&pct=%25";
    const char *signed_abs_query =
        "?Signature=ab%2Fcd%3D%3D&Key=id&next=https%3A%2F%2Fcdn.example%2F%3Fq%3D1%252F&raw=/%2B%25";
    char want[1024];
    dav_origin_t origin;
    dav_url_t base, out;

    CHECK(!dav_origin_init(&origin, 1, "Files.Example", 8443));
    CHECK(!dav_url_init(&base, &origin, "/dav/root?old=1"));
    CHECK(!dav_url_resolve(&base, signed_rel, &out));
    snprintf(want, sizeof want, "/dav/%s", signed_rel);
    check_url(&out, 1, 8443, "files.example", want);
    CHECK(dav_origin_same(&base.origin, &out.origin));

    snprintf(want, sizeof want, "/signed.bin%s", signed_abs_query);
    {
        char ref[1200];
        snprintf(ref, sizeof ref, "/other/../signed.bin%s", signed_abs_query);
        CHECK(!dav_url_resolve(&base, ref, &out));
        check_url(&out, 1, 8443, "files.example", want);
    }
    CHECK(dav_origin_same(&base.origin, &out.origin));

    CHECK(!dav_url_resolve(&base,
                           "HTTPS://CDN.Example:443/dl/file%20name.bin"
                           "?Signature=ab%2Fcd%3D%3D&Key=id",
                           &out));
    check_url(&out, 1, 443, "cdn.example", "/dl/file%20name.bin?Signature=ab%2Fcd%3D%3D&Key=id");
    CHECK(!dav_origin_same(&base.origin, &out.origin));
    CHECK(!dav_url_resolve(&base, "HTTP://CDN.Example/dl?x=%2f", &out));
    check_url(&out, 0, 80, "cdn.example", "/dl?x=%2f");
    CHECK(!dav_url_resolve(&base, "//cdn.example:9443/x?s=%2F%2B", &out));
    check_url(&out, 1, 9443, "cdn.example", "/x?s=%2F%2B");
    CHECK(!dav_url_resolve(&base, "http://[2001:DB8::9]:8080/f?q=x%2fy", &out));
    check_url(&out, 0, 8080, "2001:db8::9", "/f?q=x%2fy");

    /* A non-empty relative/absolute path drops the old query unless it has one. */
    CHECK(!dav_url_resolve(&base, "../plain", &out));
    check_url(&out, 1, 8443, "files.example", "/plain");
    CHECK(!dav_url_resolve(&base, "/absolute", &out));
    check_url(&out, 1, 8443, "files.example", "/absolute");
    CHECK(!dav_url_resolve(&base, "?fresh=%2F", &out));
    check_url(&out, 1, 8443, "files.example", "/dav/root?fresh=%2F");
    CHECK(!dav_url_resolve(&base, "file#frag?not-query", &out));
    check_url(&out, 1, 8443, "files.example", "/dav/file");
    CHECK(!dav_url_resolve(&base, "file?x=%23still-query#real-frag", &out));
    check_url(&out, 1, 8443, "files.example", "/dav/file?x=%23still-query");

    /* URL authority parsing is independent of TLS policy; davfs applies the
     * downgrade policy before contacting this origin. */
    CHECK(!dav_url_resolve(&base, "http://files.example:8443/downgrade", &out));
    check_url(&out, 0, 8443, "files.example", "/downgrade");

    /* Repeated slashes are not collapsed: signed paths can distinguish them. */
    CHECK(!dav_url_resolve(&base, "/a//b/./c//../d", &out));
    check_url(&out, 1, 8443, "files.example", "/a//b/c/d");
    CHECK(!dav_url_resolve(&base, "/a///../../x", &out));
    check_url(&out, 1, 8443, "files.example", "/a/x");
}

static void test_rejections_and_limits(void) {
    static const char *bad[] = {
        "ftp://host/x",
        "file:///etc/passwd",
        "http:/host/x",
        "http:relative",
        "https:///x",
        "http://",
        "http:///",
        "http://user@example/x",
        "http://user:pass@example/x",
        "//user:pass@example/x",
        "https://good@evil/x",
        "http://example@evil/x",
        "http://user%40evil/x",
        "http://[127.0.0.1]/x",
        "http://[hostname]/x",
        "http://[::1/x",
        "http://[::1]x/",
        "http://[]/",
        "http://2001:db8::1/x",
        "http://a:0/",
        "http://a:65536/",
        "http://a:-1/",
        "http://a:abc/",
        "http://a:/",
        "http://a:443:5/",
        "//evil\\@host/x",
        "http://evil\\host/x",
        "//host\\path/x",
        " path",
        "path with space",
        "path\twith-tab",
        "path\rwith-cr",
        "path\nwith-lf",
        "path\x7fwith-del",
        "a:b",
        "1http://host/x",
    };
    dav_origin_t origin;
    dav_url_t base, out;
    char big[DAV_URL_MAX + 32];
    size_t i;

    CHECK(!dav_origin_init(&origin, 1, "files.example", 8443));
    CHECK(!dav_url_init(&base, &origin, "/dav/root?old=1"));
    for (i = 0; i < sizeof bad / sizeof bad[0]; i++) bad_ref(&base, bad[i]);

    CHECK(!dav_url_resolve(&base, "http://host/path@ok?q=a@b", &out));
    check_url(&out, 0, 80, "host", "/path@ok?q=a@b");

    memset(big, 'a', sizeof big - 1);
    big[sizeof big - 1] = '\0';
    CHECK(dav_url_resolve(&base, big, &out) == DAV_URL_ETOOLONG);
    memset(big, 'a', sizeof big - 1);
    memcpy(big, "http://h/", 9);
    CHECK(dav_url_resolve(&base, big, &out) == DAV_URL_ETOOLONG);
    memset(big, 'a', sizeof big - 1);
    big[0] = '/';
    big[1] = '\0';
    /* A complete path fits the output struct. */
    {
        size_t i;
        for (i = 1; i < sizeof big - 1; i++) big[i] = 'a';
    }
    big[DAV_URL_MAX - 1] = '\0';
    CHECK(!dav_url_resolve(&base, big, &out));
    /* Merging an overlong relative path into a base directory must fail. */
    for (i = 0; i < sizeof big - 1; i++) big[i] = 'q';
    big[sizeof big - 1] = '\0';
    CHECK(dav_url_resolve(&base, big, &out) == DAV_URL_ETOOLONG);
}

static void test_fuzz_resolution(void) {
    static const unsigned char alphabet[] =
        "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/.-_%?#:@[];=+&~!$'()*,|\\";
    dav_origin_t origin;
    dav_url_t base, out;
    unsigned iter;

    CHECK(!dav_origin_init(&origin, 0, "a", 0));
    CHECK(!dav_url_init(&base, &origin, "/b/c/d;p?q=%2F"));
    for (iter = 0; iter < 30000; iter++) {
        char ref[100];
        size_t n = rnd() % (sizeof ref - 1), i;
        for (i = 0; i < n; i++) ref[i] = (char)alphabet[rnd() % (sizeof alphabet - 1)];
        ref[n] = '\0';
        if (dav_url_resolve(&base, ref, &out) == 0) {
            CHECK(out.target[0] == '/');
            CHECK(out.origin.port != 0 && out.origin.host[0] != '\0');
            CHECK(out.origin.https == 0 || out.origin.https == 1);
            if (memchr(out.target, '\0', sizeof out.target) == NULL) {
                fprintf(stderr, "FAIL unterminated target for fuzz iteration %u\n", iter);
                failures++;
                break;
            }
            if (strchr(out.target, '#') || strchr(out.target, '\n') || strchr(out.target, '\r')) {
                fprintf(stderr, "FAIL unsafe resolved target for fuzz iteration %u\n", iter);
                failures++;
                break;
            }
        }
    }
}

static void test_redirect_policy(void) {
    dav_origin_t origin;
    dav_url_t base, out;
    static const int follow[] = {301, 302, 303, 307, 308};
    static const int ordinary[] = {199, 200, 204, 300, 304, 305, 306, 309, 399, 400, 500};
    size_t i;

    CHECK(!dav_origin_init(&origin, 1, "files.example", 443));
    CHECK(!dav_url_init(&base, &origin, "/webdav/link?sig=a%2Fb"));
    CHECK(!dav_origin_init(&origin, 0, "files.example", 80));
    CHECK(!dav_url_init(&base, &origin, "/webdav/link?sig=a%2Fb"));

    for (i = 0; i < sizeof follow / sizeof follow[0]; i++) {
        CHECK(dav_url_redirect(&base, follow[i], "next?sig=a%2Fb", &out) == DAV_URL_FOLLOW);
        check_url(&out, 0, 80, "files.example", "/webdav/next?sig=a%2Fb");
    }
    for (i = 0; i < sizeof ordinary / sizeof ordinary[0]; i++)
        CHECK(dav_url_redirect(&base, ordinary[i], "/elsewhere", &out) == DAV_URL_NOT_REDIRECT);

    /* HTTP -> HTTPS is an upgrade and carries the signed raw query unchanged. */
    CHECK(dav_url_redirect(&base, 302, "https://cdn.example/dl?sig=a%2Fb", &out) == DAV_URL_FOLLOW);
    check_url(&out, 1, 443, "cdn.example", "/dl?sig=a%2Fb");

    /* Once at HTTPS, literally returning to HTTP is refused, even on the same port. */
    CHECK(dav_url_redirect(&out, 301, "http://cdn.example/signed?sig=a%2Fb", &out) ==
          DAV_URL_REDIRECT_DOWNGRADE);
    CHECK(dav_url_redirect(&out, 302, "//files.example/dl?sig=a%2Fb", &out) == DAV_URL_FOLLOW);
    check_url(&out, 1, 443, "files.example", "/dl?sig=a%2Fb");
    CHECK(dav_url_redirect(&out, 302, "http://files.example/dl", &out) == DAV_URL_REDIRECT_DOWNGRADE);
    /* ... and the URL it was asked about is as it was. davfs then reads where the answer leads all
     * the same, resolving in place: a server behind a proxy answers a folder asked for without its
     * slash with "http://<its inner name>/<the folder>/", and only that path is taken from it. */
    check_url(&out, 1, 443, "files.example", "/dl?sig=a%2Fb");
    {
        dav_url_t at = out;
        CHECK(dav_url_redirect(&at, 301, "http://inner.example:8080/dav/files/", &at) == DAV_URL_REDIRECT_DOWNGRADE);
        check_url(&at, 1, 443, "files.example", "/dl?sig=a%2Fb");
        CHECK(dav_url_resolve(&at, "http://inner.example:8080/dav/files/", &at) == 0);
        check_url(&at, 0, 8080, "inner.example", "/dav/files/");
    }
    CHECK(dav_url_redirect(&base, 302, "http://files.example:443/dl", &out) == DAV_URL_FOLLOW);
    check_url(&out, 0, 443, "files.example", "/dl");
    CHECK(dav_url_redirect(&base, 302, "https://files.example:443/dl", &out) == DAV_URL_FOLLOW);
    CHECK(dav_url_redirect(&out, 308, "http://files.example:8443/dl", &out) == DAV_URL_REDIRECT_DOWNGRADE);

    CHECK(dav_url_redirect(&base, 302, "", &out) == DAV_URL_REDIRECT_BAD);
    CHECK(dav_url_redirect(&base, 302, "ftp://files.example/dl", &out) == DAV_URL_REDIRECT_BAD);
    CHECK(dav_url_redirect(&base, 302, "http://user@files.example/dl", &out) == DAV_URL_REDIRECT_BAD);
    CHECK(dav_url_redirect(&base, 302, "http://files.example:99999/dl", &out) == DAV_URL_REDIRECT_BAD);
    {
        char long_location[DAV_URL_MAX + 32];
        memset(long_location, 'a', sizeof long_location - 1);
        long_location[sizeof long_location - 1] = '\0';
        CHECK(dav_url_redirect(&base, 307, long_location, &out) == DAV_URL_REDIRECT_TOO_LONG);
    }

    /* Read-like methods may follow a redirect to another origin. Unsafe WebDAV
     * operations must stay on the configured origin, and 303 never rewrites
     * them (or PROPFIND) into a GET. */
    CHECK(dav_url_method_may_cross_origin("GET"));
    CHECK(dav_url_method_may_cross_origin("HEAD"));
    CHECK(dav_url_method_may_cross_origin("PROPFIND"));
    CHECK(!dav_url_method_may_cross_origin("MKCOL"));
    CHECK(!dav_url_method_may_cross_origin("DELETE"));
    CHECK(!dav_url_method_may_cross_origin("MOVE"));
    CHECK(!dav_url_method_may_cross_origin("POST"));
    CHECK(!dav_url_method_may_cross_origin(NULL));
    CHECK(dav_url_method_may_303("GET"));
    CHECK(dav_url_method_may_303("HEAD"));
    CHECK(!dav_url_method_may_303("PROPFIND"));
    CHECK(!dav_url_method_may_303("MKCOL"));
    CHECK(!dav_url_method_may_303("DELETE"));
    CHECK(!dav_url_method_may_303("MOVE"));
    CHECK(!dav_url_method_may_303(NULL));
}

int main(void) {
    test_origins();
    test_rfc3986();
    test_signed_and_cross_origin();
    test_rejections_and_limits();
    test_fuzz_resolution();
    test_redirect_policy();
    if (failures) {
        fprintf(stderr, "dav_url selftest: %d failure(s)\n", failures);
        return 1;
    }
    puts("dav_url selftest: OK");
    return 0;
}
