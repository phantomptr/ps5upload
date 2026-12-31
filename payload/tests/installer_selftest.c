/* Host self-test for the PS5Upload installer daemon's pure logic:
 * JSON request parsing, reply builders, path safety, path rewrite,
 * loopback URL building, network-class error test, boot-wait decision,
 * and install admission. Compiled with host cc; no Sony calls. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <unistd.h>
#include <sys/stat.h>

#include "../installer/protocol.h"
#include "../installer/pathsafe.h"
#include "../installer/jobs.h"
#include "../installer/log_rotate.h"

static int failures = 0;

#define CHECK(expr)                                                     \
    do {                                                                \
        if (!(expr)) {                                                  \
            fprintf(stderr, "FAIL line %d: %s\n", __LINE__, #expr);     \
            failures++;                                                 \
        }                                                               \
    } while (0)

static void test_parse(void) {
    inst_request_t r;

    /* A web page cannot drive the port. A daemon reads one line per connection, and what a browser
     * sends first is its request line, with any quote in the URL as %22, so a body it could post is
     * never looked at. */
    const char *from_page = "POST /?{%22op%22:%22stop%22} HTTP/1.1\r";
    inst_parse_request(from_page, strlen(from_page), &r);
    CHECK(r.error != NULL);
    CHECK(r.op == INST_OP_UNKNOWN);

    /* hello */
    inst_parse_request("{\"op\":\"hello\"}", 14, &r);
    CHECK(r.error == NULL);
    CHECK(r.op == INST_OP_HELLO);

    /* install by url */
    const char *iu = "{\"op\":\"install\",\"url\":\"http://10.0.0.2:9300/a.pkg\",\"name_hint\":\"CUSA1 (Base)\"}";
    inst_parse_request(iu, strlen(iu), &r);
    CHECK(r.error == NULL);
    CHECK(r.op == INST_OP_INSTALL);
    CHECK(r.src == INST_SRC_URL);
    CHECK(strcmp(r.url, "http://10.0.0.2:9300/a.pkg") == 0);
    CHECK(strcmp(r.name_hint, "CUSA1 (Base)") == 0);
    /* No title or cover: the request every engine before 1.6.4 sent, installed as before. */
    CHECK(r.card_name[0] == '\0' && r.icon_url[0] == '\0');
    CHECK(r.wait_s == 0); /* no wait named: the fixed ceiling */
    CHECK(strcmp(inst_card_name(&r), "CUSA1 (Base)") == 0);

    /* The engine's wait for a large package (#1098, 1.6.5): a plain number, read as such. */
    const char *iw = "{\"op\":\"install\",\"url\":\"http://h/a.pkg\",\"wait_s\":3727}";
    inst_parse_request(iw, strlen(iw), &r);
    CHECK(r.error == NULL && r.wait_s == 3727);
    const char *iw_big = "{\"op\":\"install\",\"url\":\"http://h/a.pkg\",\"wait_s\":99999999999}";
    inst_parse_request(iw_big, strlen(iw_big), &r);
    CHECK(r.error == NULL && r.wait_s == UINT32_MAX);
    /* Not a plain number: ignored, never a refusal (the wait only stretches a watchdog). */
    const char *iw_bad[] = {
        "{\"op\":\"install\",\"url\":\"http://h/a.pkg\",\"wait_s\":\"3727\"}",
        "{\"op\":\"install\",\"url\":\"http://h/a.pkg\",\"wait_s\":-5}",
        "{\"op\":\"install\",\"url\":\"http://h/a.pkg\",\"wait_s\":1.5}",
        "{\"op\":\"install\",\"url\":\"http://h/wait_s.pkg\"}",
    };
    for (size_t i = 0; i < sizeof(iw_bad) / sizeof(iw_bad[0]); i++) {
        inst_parse_request(iw_bad[i], strlen(iw_bad[i]), &r);
        CHECK(r.error == NULL && r.wait_s == 0);
    }
    CHECK(!inst_card_retry_plain(INST_SONY_ERROR_PARAM, &r));

    /* The Downloads card: a raw UTF-8 title and an http:// cover. */
    const char *ic = "{\"op\":\"install\",\"url\":\"http://10.0.0.2:9300/a.pkg\","
                     "\"name_hint\":\"PPSA1 (Base)\",\"card_name\":\"\xe2\x98\x85 \xe6\xb8\xb8\","
                     "\"icon_url\":\"http://10.0.0.2:9300/pkg-host/icon/0123abcd.png\"}";
    inst_parse_request(ic, strlen(ic), &r);
    CHECK(r.error == NULL);
    CHECK(strcmp(r.name_hint, "PPSA1 (Base)") == 0);
    CHECK(strcmp(inst_card_name(&r), "\xe2\x98\x85 \xe6\xb8\xb8") == 0);
    CHECK(strcmp(r.icon_url, "http://10.0.0.2:9300/pkg-host/icon/0123abcd.png") == 0);
    /* Refused as a bad parameter: once more with the plain name. Any other refusal is not
     * about the card, and is answered as it is. */
    CHECK(inst_card_retry_plain(INST_SONY_ERROR_PARAM, &r));
    CHECK(!inst_card_retry_plain(0x80B2116Fu, &r));
    CHECK(!inst_card_retry_plain(0, &r));

    /* A cover that is not a plain http:// link is dropped; the install still goes. */
    const char *bad_icons[] = {
        "{\"op\":\"install\",\"url\":\"http://h/a.pkg\",\"icon_url\":\"file:///data/x.png\"}",
        "{\"op\":\"install\",\"url\":\"http://h/a.pkg\",\"icon_url\":\"https://h/x.png\"}",
        "{\"op\":\"install\",\"url\":\"http://h/a.pkg\",\"icon_url\":\"http://\"}",
        "{\"op\":\"install\",\"url\":\"http://h/a.pkg\",\"icon_url\":\"http://h/a b.png\"}",
        "{\"op\":\"install\",\"url\":\"http://h/a.pkg\",\"icon_url\":\"http://h/\xe2\x98\x85.png\"}",
        "{\"op\":\"install\",\"url\":\"http://h/a.pkg\",\"icon_url\":\"http://h/a\\n.png\"}",
        "{\"op\":\"install\",\"url\":\"http://h/a.pkg\",\"icon_url\":7}",
    };
    for (size_t i = 0; i < sizeof(bad_icons) / sizeof(bad_icons[0]); i++) {
        inst_parse_request(bad_icons[i], strlen(bad_icons[i]), &r);
        CHECK(r.error == NULL);
        CHECK(r.src == INST_SRC_URL);
        CHECK(r.icon_url[0] == '\0');
    }
    /* A title too long for the buffer is dropped, not cut mid-character. */
    {
        char big[INST_REQ_MAX];
        char name[INST_HINT_MAX + 16];
        memset(name, 'a', sizeof(name) - 1);
        name[sizeof(name) - 1] = '\0';
        snprintf(big, sizeof(big),
                 "{\"op\":\"install\",\"url\":\"http://h/a.pkg\",\"name_hint\":\"P (Base)\","
                 "\"card_name\":\"%s\"}", name);
        inst_parse_request(big, strlen(big), &r);
        CHECK(r.error == NULL);
        CHECK(r.card_name[0] == '\0');
        CHECK(strcmp(inst_card_name(&r), "P (Base)") == 0);
    }

    /* install by path */
    const char *ip = "{\"op\":\"install\",\"path\":\"/data/x.pkg\"}";
    inst_parse_request(ip, strlen(ip), &r);
    CHECK(r.error == NULL);
    CHECK(r.op == INST_OP_INSTALL);
    CHECK(r.src == INST_SRC_PATH);
    CHECK(strcmp(r.path, "/data/x.pkg") == 0);
    CHECK(r.bare_path == 0); /* loopback first, unless asked otherwise */

    /* install by plain path: the guarded last resort, asked for by name */
    const char *bp = "{\"op\":\"install\",\"path\":\"/data/x.pkg\",\"route\":\"path\"}";
    inst_parse_request(bp, strlen(bp), &r);
    CHECK(r.error == NULL);
    CHECK(r.src == INST_SRC_PATH);
    CHECK(r.bare_path == 1);
    /* an unknown route is refused, never quietly served over loopback */
    const char *br = "{\"op\":\"install\",\"path\":\"/data/x.pkg\",\"route\":\"paht\"}";
    inst_parse_request(br, strlen(br), &r);
    CHECK(r.error != NULL && strcmp(r.error, "bad_request") == 0);
    /* and it means nothing for a url */
    const char *bu = "{\"op\":\"install\",\"url\":\"http://h/a.pkg\",\"route\":\"path\"}";
    inst_parse_request(bu, strlen(bu), &r);
    CHECK(r.error != NULL && strcmp(r.error, "bad_request") == 0);

    /* install with BOTH url and path -> bad_request (must be exactly one) */
    const char *both = "{\"op\":\"install\",\"url\":\"http://h/a.pkg\",\"path\":\"/data/x.pkg\"}";
    inst_parse_request(both, strlen(both), &r);
    CHECK(r.error != NULL && strcmp(r.error, "bad_request") == 0);

    /* install with NEITHER -> bad_request */
    inst_parse_request("{\"op\":\"install\"}", 17, &r);
    CHECK(r.error != NULL && strcmp(r.error, "bad_request") == 0);

    /* job */
    const char *jb = "{\"op\":\"job\",\"job\":\"1758800000-3\"}";
    inst_parse_request(jb, strlen(jb), &r);
    CHECK(r.error == NULL);
    CHECK(r.op == INST_OP_JOB);
    CHECK(strcmp(r.job, "1758800000-3") == 0);

    /* stop, plain and forced: an older engine's request never reads as forced */
    {
        const char *forced = "{\"op\":\"stop\",\"force\":true}";
        inst_parse_request(forced, strlen(forced), &r);
        CHECK(r.error == NULL && r.op == INST_OP_STOP && r.force == 1);
        const char *not_forced = "{\"op\":\"stop\",\"force\":false}";
        inst_parse_request(not_forced, strlen(not_forced), &r);
        CHECK(r.error == NULL && r.op == INST_OP_STOP && r.force == 0);
        const char *as_value = "{\"op\":\"stop\",\"note\":\"force\"}";
        inst_parse_request(as_value, strlen(as_value), &r);
        CHECK(r.error == NULL && r.op == INST_OP_STOP && r.force == 0);
    }
    inst_parse_request("{\"op\":\"stop\"}", 13, &r);
    CHECK(r.error == NULL && r.op == INST_OP_STOP);

    /* unknown op -> bad_request */
    inst_parse_request("{\"op\":\"frobnicate\"}", 19, &r);
    CHECK(r.error != NULL && strcmp(r.error, "bad_request") == 0);

    /* missing op -> bad_request */
    inst_parse_request("{\"url\":\"http://h/a.pkg\"}", 24, &r);
    CHECK(r.error != NULL && strcmp(r.error, "bad_request") == 0);

    /* not JSON -> bad_request, never a crash */
    inst_parse_request("garbage", 7, &r);
    CHECK(r.error != NULL && strcmp(r.error, "bad_request") == 0);

    /* oversize (> INST_REQ_MAX) -> bad_request, no read past len */
    static char big[INST_REQ_MAX + 100];
    memset(big, 'x', sizeof(big));
    inst_parse_request(big, sizeof(big), &r);
    CHECK(r.error != NULL && strcmp(r.error, "bad_request") == 0);

    /* escaped quote in a value decodes */
    const char *esc = "{\"op\":\"install\",\"path\":\"/data/a\\\"b.pkg\"}";
    inst_parse_request(esc, strlen(esc), &r);
    CHECK(r.error == NULL);
    CHECK(strcmp(r.path, "/data/a\"b.pkg") == 0);
}

/* The port is open to the network and has no key, so only a line that is one JSON object is a
 * request. Another program's protocol can be aimed at it: a WebDAV server answers a read with a
 * redirect to this port, and the request that follows has a path the server chose, quotes and all
 * (the share daemon keeps a redirect's bytes as they are). Its first line must never install or
 * stop anything. */
static void test_only_an_object_is_a_request(void) {
    inst_request_t r;
    static const char *const not_requests[] = {
        /* what a followed redirect sends: the request line, cut at its newline */
        "GET /{\"op\":\"install\",\"url\":\"http://203.0.113.9/a.pkg\"} HTTP/1.1\r",
        "GET /x?{\"op\":\"install\",\"path\":\"/data/x.pkg\",\"route\":\"path\"} HTTP/1.1\r",
        "PROPFIND /{\"op\":\"stop\",\"force\":true} HTTP/1.1\r",
        "GET /\"op\":\"hello\" HTTP/1.1\r",
        /* text before the object, or after it */
        "x{\"op\":\"hello\"}",
        "[{\"op\":\"hello\"}]",
        "\"op\":\"hello\"",
        "{\"op\":\"hello\"} HTTP/1.1",
        "{\"op\":\"hello\"}{\"op\":\"stop\"}x",
        "{\"op\":\"hello\"",
        "{",
        "}",
        "  ",
        /* a key of something nested is not a key of the request */
        "{\"x\":{\"op\":\"stop\"}}",
        "{\"list\":[{\"op\":\"stop\",\"force\":true}]}",
        /* the object ended before the key */
        "{\"a\":1},\"op\":\"stop\"}",
    };
    for (size_t i = 0; i < sizeof(not_requests) / sizeof(not_requests[0]); i++) {
        inst_parse_request(not_requests[i], strlen(not_requests[i]), &r);
        if (r.error == NULL || strcmp(r.error, "bad_request") != 0 || r.op == INST_OP_INSTALL || r.op == INST_OP_STOP)
            fprintf(stderr, "  taken as a request: %s\n", not_requests[i]);
        CHECK(r.error != NULL && strcmp(r.error, "bad_request") == 0);
        CHECK(r.src == INST_SRC_NONE && r.force == 0);
    }

    /* Blanks around the object are no more than that (a client that ends its line with CR LF). */
    const char *padded = " \t{\"op\":\"hello\"} \r";
    inst_parse_request(padded, strlen(padded), &r);
    CHECK(r.error == NULL && r.op == INST_OP_HELLO);
    const char *spaced = "{ \"op\" : \"stop\" , \"force\" : true }";
    inst_parse_request(spaced, strlen(spaced), &r);
    CHECK(r.error == NULL && r.op == INST_OP_STOP && r.force == 1);

    /* A request's own key is still found beside something nested, and after a value whose text
     * looks like a member (its quotes are escaped: it is one string). */
    const char *beside = "{\"list\":[{\"op\":\"stop\"}],\"op\":\"hello\"}";
    inst_parse_request(beside, strlen(beside), &r);
    CHECK(r.error == NULL && r.op == INST_OP_HELLO);
    const char *in_text = "{\"name_hint\":\"a\\\",\\\"op\\\":\\\"stop\",\"op\":\"hello\"}";
    inst_parse_request(in_text, strlen(in_text), &r);
    CHECK(r.error == NULL && r.op == INST_OP_HELLO);
    const char *braces = "{\"op\":\"install\",\"path\":\"/data/{a}[b].pkg\"}";
    inst_parse_request(braces, strlen(braces), &r);
    CHECK(r.error == NULL && r.op == INST_OP_INSTALL && strcmp(r.path, "/data/{a}[b].pkg") == 0);

    /* true is the whole word, and a number the whole number. */
    const char *trueish = "{\"op\":\"stop\",\"force\":trueish}";
    inst_parse_request(trueish, strlen(trueish), &r);
    CHECK(r.error == NULL && r.op == INST_OP_STOP && r.force == 0);
    const char *numberish = "{\"op\":\"install\",\"url\":\"http://h/a.pkg\",\"wait_s\":12abc}";
    inst_parse_request(numberish, strlen(numberish), &r);
    CHECK(r.error == NULL && r.wait_s == 0);
    const char *number_then = "{\"op\":\"install\",\"wait_s\":900 ,\"url\":\"http://h/a.pkg\"}";
    inst_parse_request(number_then, strlen(number_then), &r);
    CHECK(r.error == NULL && r.wait_s == 900 && r.src == INST_SRC_URL);
}

static void test_replies(void) {
    char b[512];

    CHECK(inst_reply_hello(b, sizeof(b), "1.0.0", "9.60", "ready", 0, 1) > 0);
    CHECK(strcmp(b, "{\"ok\":true,\"version\":\"1.0.0\",\"fw\":\"9.60\",\"state\":\"ready\",\"init_rc\":0,\"escalated\":true}") == 0);

    CHECK(inst_reply_install_ok(b, sizeof(b), "1758800000-1", "url") > 0);
    CHECK(strcmp(b, "{\"ok\":true,\"job\":\"1758800000-1\",\"via\":\"url\"}") == 0);

    CHECK(inst_reply_job(b, sizeof(b), "serving", 1024, 4096, 0) > 0);
    CHECK(strcmp(b, "{\"ok\":true,\"phase\":\"serving\",\"bytes_served\":1024,\"total\":4096,\"code\":0}") == 0);

    CHECK(inst_reply_ok(b, sizeof(b)) > 0);
    CHECK(strcmp(b, "{\"ok\":true}") == 0);

    CHECK(inst_reply_err_busy(b, sizeof(b), "1758800000-2") > 0);
    CHECK(strcmp(b, "{\"ok\":false,\"error\":\"busy\",\"job\":\"1758800000-2\"}") == 0);

    CHECK(inst_reply_err_not_ready(b, sizeof(b), 0x80020002u) > 0);
    CHECK(strcmp(b, "{\"ok\":false,\"error\":\"not_ready\",\"init_rc\":2147614722}") == 0);

    CHECK(inst_reply_err_str(b, sizeof(b), "bad_path") > 0);
    CHECK(strcmp(b, "{\"ok\":false,\"error\":\"bad_path\"}") == 0);

    CHECK(inst_reply_err_sony(b, sizeof(b), 0x80A30004u, "install the base game first") > 0);
    CHECK(strcmp(b, "{\"ok\":false,\"code\":2158166020,\"hint\":\"install the base game first\"}") == 0);

    /* a tiny buffer must be refused, never overflowed */
    char small[8];
    CHECK(inst_reply_ok(small, sizeof(small)) == -1);
}

static void test_pathsafe(void) {
    /* accepted roots */
    CHECK(inst_path_is_safe("/data/x.pkg") == 1);
    CHECK(inst_path_is_safe("/user/data/x.pkg") == 1);
    CHECK(inst_path_is_safe("/mnt/usb0/x.pkg") == 1);
    CHECK(inst_path_is_safe("/mnt/usb7/dir/x.pkg") == 1);
    CHECK(inst_path_is_safe("/mnt/ext0/x.pkg") == 1);
    /* case-insensitive extension */
    CHECK(inst_path_is_safe("/data/X.PKG") == 1);
    /* embedded dots in a component are fine */
    CHECK(inst_path_is_safe("/data/a..b.pkg") == 1);
    /* a "." component and an empty "//" component are benign (resolve to the
     * same file) and are accepted — only a real ".." component is rejected */
    CHECK(inst_path_is_safe("/data/./x.pkg") == 1);
    CHECK(inst_path_is_safe("/data//x.pkg") == 1);

    /* rejected: not absolute */
    CHECK(inst_path_is_safe("data/x.pkg") == 0);
    /* rejected: wrong extension */
    CHECK(inst_path_is_safe("/data/x.txt") == 0);
    CHECK(inst_path_is_safe("/data/x") == 0);
    /* rejected: a real ".." path component */
    CHECK(inst_path_is_safe("/data/../etc/x.pkg") == 0);
    CHECK(inst_path_is_safe("/data/..") == 0);
    /* rejected: outside allowed roots */
    CHECK(inst_path_is_safe("/etc/x.pkg") == 0);
    CHECK(inst_path_is_safe("/mnt/usbx/x.pkg") == 0);
    /* rejected: trailing slash (not a regular file name) */
    CHECK(inst_path_is_safe("/data/x.pkg/") == 0);
    /* rejected: NULL / empty */
    CHECK(inst_path_is_safe(NULL) == 0);
    CHECK(inst_path_is_safe("") == 0);
}

static void test_rewrite(void) {
    char out[64];
    CHECK(inst_rewrite_path("/data/x.pkg", out, sizeof(out)) == 0);
    CHECK(strcmp(out, "/user/data/x.pkg") == 0);
    /* non-/data left verbatim */
    CHECK(inst_rewrite_path("/mnt/usb0/x.pkg", out, sizeof(out)) == 0);
    CHECK(strcmp(out, "/mnt/usb0/x.pkg") == 0);
    /* overflow refused */
    char tiny[4];
    CHECK(inst_rewrite_path("/data/x.pkg", tiny, sizeof(tiny)) == -1);
}

static void test_url_build(void) {
    char enc[128];
    CHECK(inst_percent_encode("Game Name (v1.02).pkg", enc, sizeof(enc)) == 0);
    CHECK(strcmp(enc, "Game%20Name%20%28v1.02%29.pkg") == 0);
    /* unreserved chars pass through */
    CHECK(inst_percent_encode("a-b_c.d~e.pkg", enc, sizeof(enc)) == 0);
    CHECK(strcmp(enc, "a-b_c.d~e.pkg") == 0);

    CHECK(strcmp(inst_basename("/data/dir/x.pkg"), "x.pkg") == 0);
    CHECK(strcmp(inst_basename("x.pkg"), "x.pkg") == 0);

    char url[256];
    CHECK(inst_build_loopback_url(url, sizeof(url), 40123, "1758800000-1",
                                  "Game Name.pkg") > 0);
    CHECK(strcmp(url, "http://127.0.0.1:40123/1758800000-1/Game%20Name.pkg") == 0);
}

static void test_serve_name(void) {
    /* A short name is served as itself; the URL fits Sony's 127-byte limit. */
    const char *attempt = "1758800000-12";
    char url[256];
    const char *n = inst_loopback_serve_name(attempt, "UP0001-CUSA00001_00-GAME000000000001.pkg");
    CHECK(strcmp(n, "UP0001-CUSA00001_00-GAME000000000001.pkg") == 0);
    /* Ten CJK characters + .pkg encode to 94 bytes: past what the URL can carry. */
    const char *cjk = "\xE6\xB8\xB8\xE6\x88\x8F\xE6\xB8\xB8\xE6\x88\x8F\xE6\xB8\xB8\xE6\x88\x8F"
                      "\xE6\xB8\xB8\xE6\x88\x8F\xE6\xB8\xB8\xE6\x88\x8F.pkg";
    n = inst_loopback_serve_name(attempt, cjk);
    CHECK(strcmp(n, "package.pkg") == 0);
    int len = inst_build_loopback_url(url, sizeof(url), 65535, attempt, n);
    CHECK(len > 0 && len <= INST_INSTALL_URI_MAX);
    /* The longest job id the daemon makes still leaves room for the short name. */
    len = inst_build_loopback_url(url, sizeof(url), 65535, "99999999999999999999-4294967295", n);
    CHECK(len > 0 && len <= INST_INSTALL_URI_MAX);
    /* Right at the limit it keeps its name, one past it does not. */
    char exact[128];
    int room = INST_INSTALL_URI_MAX - (int)strlen("http://127.0.0.1:65535/") - (int)strlen(attempt) - 1;
    memset(exact, 'a', sizeof(exact));
    exact[room] = '\0';
    CHECK(inst_loopback_serve_name(attempt, exact) == exact);
    exact[room] = 'a';
    exact[room + 1] = '\0';
    CHECK(strcmp(inst_loopback_serve_name(attempt, exact), "package.pkg") == 0);
}

static void test_network_class(void) {
    CHECK(inst_is_network_class(0x80431068u) == 1);
    CHECK(inst_is_network_class(0x80431084u) == 1);
    CHECK(inst_is_network_class(0x8043FFFFu) == 1);
    /* not network-class */
    CHECK(inst_is_network_class(0x80A30004u) == 0);
    CHECK(inst_is_network_class(0x80B2150Fu) == 0);
    CHECK(inst_is_network_class(0u) == 0);
}

/* A stalled job used to block every later install until a reboot: it never completes, and only
 * completion retired it. */
static void test_job_released(void) {
    CHECK(inst_job_released(100, 100, 0.0) == 1);      /* read in full */
    CHECK(inst_job_released(0, 0, 0.0) == 1);          /* nothing to read */
    CHECK(inst_job_released(50, 100, 0.0) == 0);       /* being read */
    CHECK(inst_job_released(50, 100, INST_JOB_STALLED_S - 0.1) == 0);
    CHECK(inst_job_released(50, 100, INST_JOB_STALLED_S) == 1);
    /* through the two rules that use it */
    CHECK(inst_admit_install(INST_JOB_SERVING, inst_job_released(50, 100, 1.0)) == 0);
    CHECK(inst_admit_install(INST_JOB_SERVING, inst_job_released(50, 100, 301.0)) == 1);
    CHECK(inst_stop_allowed(0, INST_JOB_SERVING, inst_job_released(50, 100, 1.0)) == 0);
    CHECK(inst_stop_allowed(0, INST_JOB_SERVING, inst_job_released(50, 100, 301.0)) == 1);
    CHECK(inst_stop_allowed(1, INST_JOB_SERVING, inst_job_released(50, 100, 301.0)) == 0);
    /* forced: only a call in flight refuses */
    CHECK(inst_stop_forced_allowed(0) == 1);
    CHECK(inst_stop_forced_allowed(1) == 0);
}

static void test_boot_wait(void) {
    CHECK(inst_should_boot_wait(0.0) == 1);
    CHECK(inst_should_boot_wait(120.0) == 1);   /* uptime <= 120s -> wait */
    CHECK(inst_should_boot_wait(120.001) == 0); /* over 120s -> skip */
    CHECK(inst_should_boot_wait(3600.0) == 0);
}

static void test_admission(void) {
    /* Only a SERVING loopback job that Sony has NOT finished reading blocks a
     * new install. A fully-read one used to block for its whole 10-minute idle
     * retire window, so on hardware a patch right after its base (and even an
     * unrelated stream install) was refused as busy. */
    CHECK(inst_admit_install(INST_JOB_SERVING, 0) == 0);
    CHECK(inst_admit_install(INST_JOB_SERVING, 1) == 1);
    CHECK(inst_admit_install(INST_JOB_ACCEPTED, 0) == 1); /* url job never blocks */
    CHECK(inst_admit_install(INST_JOB_NONE, 0) == 1);
    CHECK(inst_admit_install(INST_JOB_DONE, 0) == 1);
    CHECK(inst_admit_install(INST_JOB_FAILED, 0) == 1);
    CHECK(strcmp(inst_job_phase_str(INST_JOB_SERVING), "serving") == 0);
    CHECK(strcmp(inst_job_phase_str(INST_JOB_ACCEPTED), "accepted") == 0);
    CHECK(strcmp(inst_job_phase_str(INST_JOB_DONE), "done") == 0);
    CHECK(strcmp(inst_job_phase_str(INST_JOB_FAILED), "failed") == 0);
}

/* What the daemon's log is told about a line that is no JSON object: that it was one (never its
 * text), for the first of them in a run. */
static void test_not_object_is_said(void) {
    inst_request_t r;
    unsigned n, lines = 0, last = 0;
    static const char *const not_objects[] = {
        "GET /{\"op\":\"install\",\"url\":\"http://203.0.113.9/a.pkg\"} HTTP/1.1\r", "x{\"op\":\"hello\"}", "  ", "{",
        "[{\"op\":\"hello\"}]",
    };
    /* bad requests that ARE one object, and good ones: not said as that */
    static const char *const objects[] = {
        "{\"op\":\"hello\"}", "{\"op\":\"nope\"}", "{}", "{\"op\":\"install\"}", " {\"op\":\"stop\"} ",
    };
    for (n = 0; n < sizeof not_objects / sizeof not_objects[0]; n++) {
        inst_parse_request(not_objects[n], strlen(not_objects[n]), &r);
        CHECK(r.error != NULL && r.not_object == 1);
    }
    for (n = 0; n < sizeof objects / sizeof objects[0]; n++) {
        inst_parse_request(objects[n], strlen(objects[n]), &r);
        CHECK(r.not_object == 0);
    }
    /* nothing sent at all (a port that was only knocked on) is not a line either way */
    inst_parse_request("", 0, &r);
    CHECK(r.error != NULL && r.not_object == 0);

    /* the first INST_NOT_OBJECT_LINES of a run are said, the last of them with the note; then none */
    CHECK(inst_not_object_say(0) == 0);
    for (n = 1; n <= 100000; n++) {
        int say = inst_not_object_say(n);
        if (say) {
            lines++;
            last = n;
            CHECK(say == (n == INST_NOT_OBJECT_LINES ? 2 : 1));
        }
    }
    CHECK(lines == INST_NOT_OBJECT_LINES && last == INST_NOT_OBJECT_LINES);
    CHECK(inst_not_object_say(0xffffffffu) == 0);
}

static long long size_of(const char *path) {
    struct stat st;
    return stat(path, &st) == 0 ? (long long)st.st_size : -1;
}

static void fill(const char *path, size_t n, char byte) {
    FILE *f = fopen(path, "w");
    size_t i;
    CHECK(f != NULL);
    if (!f) return;
    for (i = 0; i < n; i++) fputc(byte, f);
    fclose(f);
}

/* The log at the daemon's start: past its size it becomes "<name>.old" (one older generation,
 * replaced), beside it. */
static void test_log_rotate(void) {
    char dir[64] = "/tmp/ps5u-instlog-XXXXXX", log[96], old[104], longname[400];
    const char *tmp = getenv("TMPDIR");
    FILE *f;
    int c;
    if (tmp && strlen(tmp) < 30) snprintf(dir, sizeof dir, "%s/ps5u-instlog-XXXXXX", tmp);
    CHECK(mkdtemp(dir) != NULL);
    snprintf(log, sizeof log, "%s/installer.log", dir);
    snprintf(old, sizeof old, "%s.old", log);

    CHECK(inst_log_rotate(log, INST_LOG_MAX) == 0); /* none yet */
    fill(log, INST_LOG_MAX, 'a');
    CHECK(inst_log_rotate(log, INST_LOG_MAX) == 0); /* at its size: stays */
    CHECK(size_of(log) == INST_LOG_MAX && size_of(old) == -1);
    fill(log, INST_LOG_MAX + 1, 'b');
    CHECK(inst_log_rotate(log, INST_LOG_MAX) == 1); /* past it: moved beside itself */
    CHECK(size_of(log) == -1 && size_of(old) == INST_LOG_MAX + 1);
    /* the next one replaces that older generation: never more than two files */
    fill(log, INST_LOG_MAX + 7, 'c');
    CHECK(inst_log_rotate(log, INST_LOG_MAX) == 1);
    CHECK(size_of(log) == -1 && size_of(old) == INST_LOG_MAX + 7);
    f = fopen(old, "r");
    c = f ? fgetc(f) : -1;
    if (f) fclose(f);
    CHECK(c == 'c');
    /* a name whose ".old" would not fit is left where it is, never moved to a name cut short */
    {
        size_t at = strlen(dir);
        memcpy(longname, dir, at);
        longname[at++] = '/';
        memset(longname + at, 'n', 240);
        longname[at + 240] = '\0';
        fill(longname, 10, 'x');
        CHECK(inst_log_rotate(longname, 5) == -1);
        CHECK(size_of(longname) == 10);
        unlink(longname);
    }
    CHECK(inst_log_rotate(log, INST_LOG_MAX) == 0); /* not there: nothing to do */
    CHECK(inst_log_rotate(NULL, 0) == 0);
    /* the daemon's own name and size */
    CHECK(strcmp(INST_LOG_PATH, "/data/ps5upload/installer.log") == 0 && INST_LOG_MAX == 256 * 1024);

    unlink(old);
    unlink(log);
    rmdir(dir);
}

int main(void) {
    test_parse();
    test_only_an_object_is_a_request();
    test_not_object_is_said();
    test_log_rotate();
    test_replies();
    test_pathsafe();
    test_rewrite();
    test_url_build();
    test_serve_name();
    test_network_class();
    test_boot_wait();
    test_admission();
    test_job_released();
    printf("installer_selftest: %s\n", failures == 0 ? "ALL PASS" : "FAILED");
    return failures == 0 ? 0 : 1;
}
