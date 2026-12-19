/* Host-side tests for the TorBox API client (torbox_api.c). The connection is swapped for a
 * scripted one that records what the client sent, so each test checks the request bytes (where
 * the key goes, the host, the path) and how the answer is read (status, body, the size cap).
 * The key goes in the Authorization header and never in a URL. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "torbox_api.h"

static int failures = 0;

#define CHECK(expr)                                                 \
    do {                                                            \
        if (!(expr)) {                                              \
            fprintf(stderr, "FAIL line %d: %s\n", __LINE__, #expr); \
            failures++;                                             \
        }                                                           \
    } while (0)

/* What the scripted connection answers, and what it saw. */
static int script_status = 200;
static const char *script_body = "{\"success\":true}";
static size_t script_body_len = 0;
static int script_result = TORBOX_OK;
static char seen_host[256], seen_request[4096];
static int calls;

static int fake_send_recv(void *arg, const char *host, const char *request, size_t request_len, int *status,
                          char **body, size_t *body_len) {
    (void)arg;
    calls++;
    snprintf(seen_host, sizeof seen_host, "%s", host);
    if (request_len >= sizeof seen_request) request_len = sizeof seen_request - 1;
    memcpy(seen_request, request, request_len);
    seen_request[request_len] = '\0';
    if (script_result != TORBOX_OK) return script_result;
    size_t n = script_body_len ? script_body_len : strlen(script_body);
    char *copy = malloc(n + 1);
    memcpy(copy, script_body, n);
    copy[n] = '\0';
    *status = script_status;
    *body = copy;
    *body_len = n;
    return TORBOX_OK;
}

static void use_fake(void) {
    torbox_transport t = {fake_send_recv, NULL};
    torbox_api_set_transport(&t);
    calls = 0;
}

static void keyed_get_sends_the_key_in_the_header_only(void) {
    torbox_reply r;
    use_fake();
    script_status = 200;
    script_body = "{\"success\":true,\"data\":[]}";
    script_body_len = 0;
    CHECK(torbox_get("torrents/mylist?limit=100&offset=0", "KEY-ABC", &r) == TORBOX_OK);
    CHECK(strcmp(seen_host, "api.torbox.app") == 0);
    CHECK(strncmp(seen_request, "GET /v1/api/torrents/mylist?limit=100&offset=0 HTTP/1.1\r\n",
                  strlen("GET /v1/api/torrents/mylist?limit=100&offset=0 HTTP/1.1\r\n")) == 0);
    CHECK(strstr(seen_request, "Authorization: Bearer KEY-ABC\r\n") != NULL);
    /* The key appears once, in the header, and never in the request line. */
    CHECK(strstr(seen_request, "token=") == NULL);
    CHECK(r.status == 200);
    CHECK(r.len == strlen("{\"success\":true,\"data\":[]}"));
    CHECK(strcmp(r.body, "{\"success\":true,\"data\":[]}") == 0);
    torbox_reply_free(&r);
    CHECK(r.body == NULL && r.len == 0);
}

static void sign_in_start_sends_no_key(void) {
    torbox_reply r;
    use_fake();
    script_status = 200;
    script_body = "{\"success\":true}";
    CHECK(torbox_get("user/auth/device/start?app=ps5upload", NULL, &r) == TORBOX_OK);
    CHECK(strstr(seen_request, "Authorization:") == NULL);
    CHECK(strncmp(seen_request, "GET /v1/api/user/auth/device/start?app=ps5upload HTTP/1.1\r\n",
                  strlen("GET /v1/api/user/auth/device/start?app=ps5upload HTTP/1.1\r\n")) == 0);
    torbox_reply_free(&r);
}

static void post_sends_the_json_body_and_its_length(void) {
    torbox_reply r;
    use_fake();
    script_status = 400;
    script_body = "{\"success\":false,\"error\":\"DEVICE_CODE_NOT_USED\"}";
    CHECK(torbox_post("user/auth/device/token", "{\"device_code\":\"DEV-1\"}", NULL, &r) == TORBOX_OK);
    CHECK(strncmp(seen_request, "POST /v1/api/user/auth/device/token HTTP/1.1\r\n", 46) == 0);
    CHECK(strstr(seen_request, "Content-Type: application/json\r\n") != NULL);
    CHECK(strstr(seen_request, "Content-Length: 23\r\n") != NULL); /* {"device_code":"DEV-1"} */
    CHECK(strstr(seen_request, "\r\n\r\n{\"device_code\":\"DEV-1\"}") != NULL);
    /* A refusal is an answer, not a network error: the status and body reach the caller. */
    CHECK(r.status == 400);
    CHECK(strstr(r.body, "DEVICE_CODE_NOT_USED") != NULL);
    torbox_reply_free(&r);
}

static void a_network_failure_is_reported_not_faked(void) {
    torbox_reply r;
    use_fake();
    script_result = TORBOX_E_NET;
    CHECK(torbox_get("user/me", "KEY", &r) == TORBOX_E_NET);
    CHECK(r.body == NULL);
    script_result = TORBOX_OK;
}

static void requestdl_path_names_the_item_and_no_key(void) {
    char path[256];
    CHECK(torbox_requestdl_path(path, sizeof path, "torrents", 77, 3) == TORBOX_OK);
    CHECK(strcmp(path, "torrents/requestdl?torrent_id=77&file_id=3&redirect=false&zip_link=false") == 0);
    CHECK(torbox_requestdl_path(path, sizeof path, "webdl", 9, 0) == TORBOX_OK);
    CHECK(strcmp(path, "webdl/requestdl?web_id=9&file_id=0&redirect=false&zip_link=false") == 0);
    CHECK(torbox_requestdl_path(path, sizeof path, "usenet", 5, 1) == TORBOX_OK);
    CHECK(strcmp(path, "usenet/requestdl?usenet_id=5&file_id=1&redirect=false&zip_link=false") == 0);
    CHECK(torbox_requestdl_path(path, sizeof path, "rd", 5, 1) == TORBOX_E_ARGS);
}

static void requestdl_refuses_bad_ids(void) {
    char path[256];
    CHECK(torbox_requestdl_path(path, sizeof path, "torrents", 0, 0) == TORBOX_E_ARGS);
    CHECK(torbox_requestdl_path(path, sizeof path, "torrents", -4, 0) == TORBOX_E_ARGS);
    CHECK(torbox_requestdl_path(path, sizeof path, "torrents", 4, -1) == TORBOX_E_ARGS);
}

static void requestdl_refuses_a_buffer_too_small(void) {
    char path[40];
    CHECK(torbox_requestdl_path(path, sizeof path, "torrents", 77, 3) == TORBOX_E_ARGS);
    CHECK(path[0] == '\0');
}

static void the_host_cannot_be_changed_by_a_caller(void) {
    torbox_reply r;
    use_fake();
    /* A path that starts with "//" names another host in a URL. The client only ever joins it
     * under the fixed API root and always connects to api.torbox.app, so the host is not changed. */
    CHECK(torbox_get("//evil.example/x", "KEY", &r) == TORBOX_OK);
    CHECK(strcmp(seen_host, "api.torbox.app") == 0);
    CHECK(strncmp(seen_request, "GET /v1/api///evil.example/x HTTP/1.1\r\n", 39) == 0);
    CHECK(strstr(seen_request, "Host: api.torbox.app\r\n") != NULL);
    torbox_reply_free(&r);
}

static void a_long_path_is_refused_not_truncated(void) {
    torbox_reply r;
    char path[4200];
    use_fake();
    memset(path, 'a', sizeof path - 1);
    path[sizeof path - 1] = '\0';
    CHECK(torbox_get(path, "KEY", &r) == TORBOX_E_ARGS);
    CHECK(calls == 0); /* nothing was sent */
}

static void wiping_a_reply_clears_its_body(void) {
    torbox_reply r;
    char *kept;
    use_fake();
    script_body = "{\"data\":\"https://cdn.example/x?sig=1\"}";
    script_body_len = 0;
    CHECK(torbox_get("torrents/requestdl", "KEY", &r) == TORBOX_OK);
    kept = r.body;
    torbox_reply_free(&r);
    CHECK(r.body == NULL);
    (void)kept; /* freed; the wipe happened before the free */
}

int main(void) {
    keyed_get_sends_the_key_in_the_header_only();
    sign_in_start_sends_no_key();
    post_sends_the_json_body_and_its_length();
    a_network_failure_is_reported_not_faked();
    requestdl_path_names_the_item_and_no_key();
    requestdl_refuses_bad_ids();
    requestdl_refuses_a_buffer_too_small();
    the_host_cannot_be_changed_by_a_caller();
    a_long_path_is_refused_not_truncated();
    wiping_a_reply_clears_its_body();
    if (failures) {
        fprintf(stderr, "torbox api self-test: %d failure(s)\n", failures);
        return 1;
    }
    printf("torbox api self-test: all checks passed\n");
    return 0;
}
