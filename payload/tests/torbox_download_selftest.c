/* Host-side tests for the TorBox "Download to PS5" request (torbox_download.c). The expected
 * results come from the desktop engine's rules (console_download.rs `check`) and the download
 * job's own parser (http_download.c http_dl_parse_url); a case that one side refuses and the
 * other accepts would hide a bad request until the console refused it. */
#include <stdio.h>
#include <string.h>

#include "torbox_download.h"

static int failures = 0;

#define CHECK(expr)                                                 \
    do {                                                            \
        if (!(expr)) {                                              \
            fprintf(stderr, "FAIL line %d: %s\n", __LINE__, #expr); \
            failures++;                                             \
        }                                                           \
    } while (0)

static void link_rules(void) {
    /* Accepted: a plain http or https link, with a port and a query. The scheme is read in any
     * case, as the download job's own parser (http_dl_parse_url, prefix_ci) reads it. */
    CHECK(torbox_link_ok("https://cdn.example.net/UP0001.pkg?sig=abc"));
    CHECK(torbox_link_ok("http://10.0.0.5:8080/file.pkg"));
    CHECK(torbox_link_ok("HTTPS://cdn.example.net/a.pkg"));

    /* Refused: the other schemes, a missing host, a user name, an IPv6 literal, a fragment. */
    CHECK(!torbox_link_ok("ftp://example.net/file.pkg"));
    CHECK(!torbox_link_ok("file:///tmp/a.pkg"));
    CHECK(!torbox_link_ok("https:///path-only"));
    CHECK(!torbox_link_ok("https://user:pw@example.net/a.pkg"));
    CHECK(!torbox_link_ok("https://[2001:db8::1]/a.pkg"));
    CHECK(!torbox_link_ok("https://example.net/a.pkg#frag"));
    /* A port is 1 to 65535, as the download job reads it. */
    CHECK(!torbox_link_ok("https://example.net:99999/a.pkg"));
    CHECK(!torbox_link_ok("https://example.net:0/a.pkg"));
    CHECK(!torbox_link_ok("https://example.net:/a.pkg"));
    CHECK(torbox_link_ok("https://example.net:65535/a.pkg"));
    /* A space, a tab, a backslash or a control character is not a link the console fetches. */
    CHECK(!torbox_link_ok("https://example.net/a b.pkg"));
    CHECK(!torbox_link_ok("https://example.net/a\tb.pkg"));
    CHECK(!torbox_link_ok("https://example.net/a\\b.pkg"));
    CHECK(!torbox_link_ok("https://example.net/a\x7f.pkg"));
    CHECK(!torbox_link_ok(NULL));
    CHECK(!torbox_link_ok(""));
}

static void request_text(void) {
    char out[1024];
    int n = torbox_download_args(out, sizeof out, "https://cdn.example.net/UP0001.pkg?sig=abc",
                                 "/data/ps5upload/downloads", "UP0001.pkg", 0);
    CHECK(n > 0);
    CHECK(n == (int)strlen(out));
    CHECK(strcmp(out,
                 "{\"url\":\"https://cdn.example.net/UP0001.pkg?sig=abc\","
                 "\"path\":\"/data/ps5upload/downloads/UP0001.pkg\","
                 "\"overwrite\":false,\"insecure\":false,\"connections\":4,\"dns_fallback\":true}") == 0);

    /* overwrite is passed through, and a folder that ends in "/" is joined once. */
    n = torbox_download_args(out, sizeof out, "https://a.example/x.pkg", "/data/ps5upload/", "x.pkg", 1);
    CHECK(n > 0);
    CHECK(strstr(out, "\"path\":\"/data/ps5upload/x.pkg\"") != NULL);
    CHECK(strstr(out, "\"overwrite\":true") != NULL);

    /* The root folder joins without a double slash. */
    n = torbox_download_args(out, sizeof out, "https://a.example/x.pkg", "/", "x.pkg", 0);
    CHECK(n > 0);
    CHECK(strstr(out, "\"path\":\"/x.pkg\"") != NULL);
}

static void escaping_matches_the_job_reader(void) {
    char out[1024];
    /* A quote and a backslash in the link (the link is refused for a backslash, so only the quote
     * case reaches the request) and a non-ASCII name must survive as escaped JSON. */
    int n = torbox_download_args(out, sizeof out, "https://a.example/x.pkg?q=%22quoted%22",
                                 "/data/ps5upload", "Ünïcode game.pkg", 0);
    CHECK(n > 0);
    CHECK(strstr(out, "\"url\":\"https://a.example/x.pkg?q=%22quoted%22\"") != NULL);
    /* The name's bytes pass through unchanged: the JSON writer escapes only what JSON needs. */
    CHECK(strstr(out, "\"path\":\"/data/ps5upload/Ünïcode game.pkg\"") != NULL);
}

static void folder_rules(void) {
    char out[1024];
    /* Refused: a relative folder, a parent step, an empty part, a control character. */
    CHECK(torbox_download_args(out, sizeof out, "https://a.example/x.pkg", "data/ps5upload", "x.pkg", 0) == -1);
    CHECK(torbox_download_args(out, sizeof out, "https://a.example/x.pkg", "/data/../etc", "x.pkg", 0) == -1);
    CHECK(torbox_download_args(out, sizeof out, "https://a.example/x.pkg", "/data/..", "x.pkg", 0) == -1);
    CHECK(torbox_download_args(out, sizeof out, "https://a.example/x.pkg", "/data//ps5", "x.pkg", 0) == -1);
    CHECK(torbox_download_args(out, sizeof out, "https://a.example/x.pkg", "/data/./ps5", "x.pkg", 0) == -1);
    CHECK(torbox_download_args(out, sizeof out, "https://a.example/x.pkg", "/data/p\n5", "x.pkg", 0) == -1);
    CHECK(torbox_download_args(out, sizeof out, "https://a.example/x.pkg", NULL, "x.pkg", 0) == -1);
    CHECK(out[0] == '\0' || torbox_download_args(out, sizeof out, "x", "/", "x", 0) == -1);

    /* Accepted: a name with a dot in it and a folder with a dot in its name. */
    CHECK(torbox_download_args(out, sizeof out, "https://a.example/x.pkg", "/data/.hidden.d", "x.pkg", 0) > 0);
}

static void name_rules(void) {
    char out[1024];
    const char *link = "https://a.example/x.pkg";
    /* Refused: empty, "." and "..", a slash, and the characters the desktop strips. */
    CHECK(torbox_download_args(out, sizeof out, link, "/data", "", 0) == -1);
    CHECK(torbox_download_args(out, sizeof out, link, "/data", ".", 0) == -1);
    CHECK(torbox_download_args(out, sizeof out, link, "/data", "..", 0) == -1);
    CHECK(torbox_download_args(out, sizeof out, link, "/data", "a/b.pkg", 0) == -1);
    CHECK(torbox_download_args(out, sizeof out, link, "/data", "a:b.pkg", 0) == -1);
    CHECK(torbox_download_args(out, sizeof out, link, "/data", "a*b.pkg", 0) == -1);
    CHECK(torbox_download_args(out, sizeof out, link, "/data", "a\"b.pkg", 0) == -1);
    CHECK(torbox_download_args(out, sizeof out, link, "/data", "a\\b.pkg", 0) == -1);
    CHECK(torbox_download_args(out, sizeof out, link, "/data", "a\x01.pkg", 0) == -1);
    /* A space is a normal part of a name. */
    CHECK(torbox_download_args(out, sizeof out, link, "/data", "Game Name.pkg", 0) > 0);
}

int main(void) {
    link_rules();
    request_text();
    escaping_matches_the_job_reader();
    folder_rules();
    name_rules();
    if (failures) {
        fprintf(stderr, "torbox download self-test: %d failure(s)\n", failures);
        return 1;
    }
    printf("torbox download self-test: all checks passed\n");
    return 0;
}
