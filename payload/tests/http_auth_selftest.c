/* Host self-test for WebDAV sign-in (payload/smb/http_auth.c): the desktop app's Digest vectors
 * (RFC 2617 3.5 for MD5, the same request by SHA-256), challenge parsing, the header's uri / nc /
 * opaque, renewal on a stale or new nonce, Basic, and a fuzz loop over challenge text. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "http_auth.h"

static int failures;

#define CHECK(cond)                                                                                    \
    do {                                                                                               \
        if (!(cond)) {                                                                                 \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);                            \
            failures++;                                                                                \
        }                                                                                              \
    } while (0)

static void test_vectors(void) {
    static const struct {
        const char *alg;
        int id;
        const char *want;
    } v[] = {
        {"MD5", HTTP_DIGEST_MD5, "6629fae49393a05397450978507c4ef1"},
        {"SHA-256", HTTP_DIGEST_SHA256, "5abdd07184ba512a22c53f41470e5eea7dcaa3a93a59b630c13dfe0a5dc6e38b"},
    };
    size_t i;
    for (i = 0; i < 2; i++) {
        char hdr[512], got[65];
        http_digest_ch_t c;
        snprintf(hdr, sizeof hdr,
                 "Digest realm=\"testrealm@host.com\", qop=\"auth,auth-int\", algorithm=%s, "
                 "nonce=\"dcd98b7102dd2f0e8b11d0f600bfb0c093\", opaque=\"5ccc069c403ebaf9f0171e9517f40e41\"",
                 v[i].alg);
        CHECK(http_digest_parse(hdr, &c) == 0);
        CHECK(!strcmp(c.realm, "testrealm@host.com"));
        CHECK(c.qop == 1 && c.alg == v[i].id && c.has_opaque);
        http_digest_response(c.alg, "Mufasa", c.realm, "Circle Of Life", "GET", "/dir/index.html", c.nonce, 1,
                             "0a4f113b", c.qop, got);
        CHECK(!strcmp(got, v[i].want));
    }
}

static void test_parse(void) {
    http_digest_ch_t c, best;
    CHECK(http_digest_parse("Basic realm=\"x\"", &c) != 0);
    CHECK(http_digest_parse("Digest realm=\"x\", nonce=\"n\", algorithm=MD5-sess", &c) != 0);
    CHECK(http_digest_parse("Digest realm=\"x\", nonce=\"n\", qop=\"auth-int\"", &c) != 0);
    CHECK(http_digest_parse("Digest nonce=\"n\"", &c) != 0);
    CHECK(http_digest_parse("Digest realm=\"a\\\"b\", nonce=n", &c) == 0);
    CHECK(!strcmp(c.realm, "a\"b") && !strcmp(c.nonce, "n") && c.qop == 0);
    memset(&best, 0, sizeof best);
    http_digest_offer(&best, "Basic realm=\"x\"");
    CHECK(!best.ok);
    http_digest_offer(&best, "Digest realm=\"x\", nonce=\"m\"");
    http_digest_offer(&best, "Digest realm=\"x\", nonce=\"s\", algorithm=SHA-256");
    http_digest_offer(&best, "Digest realm=\"x\", nonce=\"t\"");
    CHECK(best.ok && best.alg == HTTP_DIGEST_SHA256 && !strcmp(best.nonce, "s"));
}

static void test_header(void) {
    http_auth_t a;
    http_digest_ch_t c, f;
    char out[1024];
    http_auth_init(&a, "u", "p");
    CHECK(http_digest_parse("Digest realm=\"r\", nonce=\"n\", qop=\"auth\"", &c) == 0);
    http_auth_use_digest(&a, &c);
    CHECK(http_auth_header(&a, "PROPFIND", "/dav/a%20b?x=1", out, sizeof out) > 0);
    CHECK(strstr(out, "uri=\"/dav/a%20b?x=1\"") != NULL);
    CHECK(strstr(out, "nc=00000001") != NULL);
    CHECK(http_auth_header(&a, "GET", "/", out, sizeof out) > 0 && strstr(out, "nc=00000002"));
    (void)http_digest_parse("Digest realm=\"r\", nonce=\"n\"", &f);
    CHECK(http_auth_renew(&a, &f) == 0); /* a wrong password */
    (void)http_digest_parse("Digest realm=\"r\", nonce=\"n\", stale=true", &f);
    CHECK(http_auth_renew(&a, &f) == 1);
    (void)http_digest_parse("Digest realm=\"r\", nonce=\"m\", opaque=\"o\\\"q\"", &f);
    CHECK(http_auth_renew(&a, &f) == 1);
    CHECK(http_auth_header(&a, "GET", "/", out, sizeof out) > 0);
    CHECK(strstr(out, "nonce=\"m\"") && strstr(out, "response=\"") && strstr(out, "opaque=\"o\\\"q\""));
    CHECK(strstr(out, "nc=00000001") == NULL); /* no qop: no nc */
    CHECK(http_auth_header(&a, "GET", "/", out, 20) == -1);
    http_auth_wipe(&a);

    http_auth_init(&a, "Aladdin", "open sesame");
    CHECK(http_auth_header(&a, "GET", "/", out, sizeof out) > 0);
    CHECK(!strcmp(out, "Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ=="));
    http_auth_init(&a, "", "x");
    CHECK(http_auth_header(&a, "GET", "/", out, sizeof out) == 0);
}

static uint32_t g_rng = 7;
static uint32_t rnd(void) {
    g_rng ^= g_rng << 13;
    g_rng ^= g_rng >> 17;
    g_rng ^= g_rng << 5;
    return g_rng;
}

static void fuzz(unsigned n) {
    static const char *tok[] = {"Digest ", "realm", "nonce", "opaque", "qop", "algorithm", "stale", "=", "\"",
                                "\\", ",", " ", "auth", "SHA-256", "MD5", "true", "x", ""};
    char hdr[600];
    unsigned i;
    for (i = 0; i < n; i++) {
        size_t o = 0;
        http_digest_ch_t c;
        http_auth_t a;
        char out[2048];
        while (o + 20 < sizeof hdr && rnd() % 24) {
            const char *t = tok[rnd() % (sizeof tok / sizeof *tok)];
            size_t tl = strlen(t);
            memcpy(hdr + o, t, tl);
            o += tl;
            if (rnd() % 9 == 0) hdr[o++] = (char)(rnd() % 255 + 1);
        }
        hdr[o] = '\0';
        if (http_digest_parse(hdr, &c) == 0) {
            CHECK(c.ok && strlen(c.realm) < HTTP_AUTH_FIELD && strlen(c.nonce) < HTTP_AUTH_FIELD);
            http_auth_init(&a, "user", "pw");
            http_auth_use_digest(&a, &c);
            (void)http_auth_header(&a, "GET", "/x", out, sizeof out);
            (void)http_auth_header(&a, "GET", "/x", out, 64);
        }
    }
}

int main(void) {
    test_vectors();
    test_parse();
    test_header();
    fuzz(50000);
    if (failures) {
        fprintf(stderr, "http_auth self-test: %d failure(s)\n", failures);
        return 1;
    }
    printf("http_auth self-test: all checks passed (50000 fuzz cases)\n");
    return 0;
}
