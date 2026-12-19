/* Host-side tests for the console's TorBox routes (webui_torbox.c). TorBox is a scripted transport
 * that records each request; the web UI's reply and the AVA1 job call are captured here. Each test
 * checks what the page receives (never the key or the device code) and what TorBox and the job get. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "ava1_app_gen.h"
#include "ava1_gen.h"
#include "torbox_api.h"
#include "torbox_key.h"
#include "webui_torbox.h"

static int failures;
#define CHECK(c)                                                                      \
    do {                                                                              \
        if (!(c)) {                                                                   \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #c);              \
            failures++;                                                               \
        }                                                                             \
    } while (0)

/* What the page received: the last reply's status and body. */
static int reply_status;
static char reply_body[TORBOX_URL_MAX + 1024];

void webui_send(int fd, int status, const char *ctype, const void *body, size_t len) {
    (void)fd;
    (void)ctype;
    reply_status = status;
    if (len >= sizeof reply_body) len = sizeof reply_body - 1;
    memcpy(reply_body, body, len);
    reply_body[len] = '\0';
}

/* The job call: records the op and its arguments as the PS5 would decode them. */
static int job_calls;
static uint8_t job_op;
static char job_args[4096];
static int job_method_ok;

int ava1_payload_rpc(uint16_t method, const uint8_t *body, uint32_t body_len, uint8_t *out, size_t cap,
                     size_t *out_len) {
    ava1_job_run_t m;
    (void)out;
    (void)cap;
    *out_len = 0;
    job_calls++;
    job_method_ok = method == AVA1_METHOD_JOB_RUN;
    if (ava1_job_run_decode(body, body_len, &m) == 0) {
        job_op = m.op;
        snprintf(job_args, sizeof job_args, "%.*s", (int)m.args_len, (const char *)m.args);
    }
    return 0;
}

void ctasks_started(const uint8_t id[16], const char *kind, const char *path, uint64_t now_ms) {
    (void)id;
    (void)kind;
    (void)path;
    (void)now_ms;
}

/* TorBox: a scripted answer and the request bytes that were sent. */
static int tb_calls;
static int tb_status;
static const char *tb_answer = "";
static char tb_request[4096];

static int fake_send_recv(void *arg, const char *host, const char *request, size_t request_len, int *status,
                          char **body, size_t *body_len) {
    size_t n = strlen(tb_answer);
    (void)arg;
    (void)host;
    tb_calls++;
    snprintf(tb_request, sizeof tb_request, "%.*s", (int)(request_len < 4000 ? request_len : 4000), request);
    *status = tb_status;
    *body = malloc(n + 1);
    memcpy(*body, tb_answer, n + 1);
    *body_len = n;
    return TORBOX_OK;
}

static void tb_script(int status, const char *answer) {
    tb_status = status;
    tb_answer = answer;
}

static int has(const char *hay, const char *needle) { return strstr(hay, needle) != NULL; }

/* Calls a route with a JSON body and returns the reply status (reply_body holds the answer). */
typedef void (*route_fn)(const char *b, size_t n, uint8_t *out, int fd);
static int call_route(route_fn fn, const char *body) {
    uint8_t out[16];
    reply_status = 0;
    reply_body[0] = '\0';
    fn(body, strlen(body), out, 7);
    return reply_status;
}

static const char *const KEY = "KEY-XYZ-123";

static void signin_start_hides_the_device_code_and_untrusted_pages(void) {
    tb_script(200,
              "{\"success\":true,\"data\":{\"device_code\":\"DEV-SECRET-1\",\"code\":\"ABCD-1234\","
              "\"verification_url\":\"https://evil.example/x\","
              "\"verification_url_complete\":\"https://evil.example/y\",\"expires_in\":600,\"interval\":5}}");
    CHECK(call_route(webui_torbox_signin_start, "{}") == 200);
    CHECK(has(tb_request, "GET /v1/api/user/auth/device/start?app=ps5upload HTTP/1.1\r\n"));
    CHECK(has(reply_body, "\"user_code\":\"ABCD-1234\""));
    /* An untrusted page is replaced by TorBox's own sign-in page. */
    CHECK(has(reply_body, "\"verify_url\":\"https://tor.box/link\""));
    CHECK(!has(reply_body, "DEV-SECRET-1"));
    CHECK(!has(reply_body, "evil.example"));

    tb_script(200,
              "{\"success\":true,\"data\":{\"device_code\":\"DEV-SECRET-1\",\"code\":\"ABCD-1234\","
              "\"verification_url_complete\":\"https://torbox.app/link?code=ABCD-1234\",\"expires_in\":900,"
              "\"interval\":3}}");
    CHECK(call_route(webui_torbox_signin_start, "{}") == 200);
    CHECK(has(reply_body, "\"verify_url\":\"https://torbox.app/link?code=ABCD-1234\""));
    CHECK(has(reply_body, "\"expires_in\":900"));
    CHECK(has(reply_body, "\"interval\":3"));
    CHECK(!has(reply_body, "DEV-SECRET-1"));
}

static void poll_needs_a_started_signin(void) {
    int calls_before;
    /* Signing out clears any pending sign-in, so a poll now has nothing to poll. */
    CHECK(call_route(webui_torbox_signout, "{}") == 200);
    calls_before = tb_calls;
    CHECK(call_route(webui_torbox_signin_poll, "{}") == 409);
    CHECK(tb_calls == calls_before);

    tb_script(200,
              "{\"success\":true,\"data\":{\"device_code\":\"DEV-SECRET-1\",\"code\":\"ABCD-1234\","
              "\"verification_url\":\"https://torbox.app/link\",\"expires_in\":600,\"interval\":5}}");
    CHECK(call_route(webui_torbox_signin_start, "{}") == 200);
    /* TorBox says the code expired: the page is told so and the pending state is cleared. */
    tb_script(404, "{\"success\":false,\"error\":\"ITEM_NOT_FOUND\"}");
    CHECK(call_route(webui_torbox_signin_poll, "{}") == 200);
    CHECK(has(reply_body, "\"status\":\"expired\""));
    CHECK(call_route(webui_torbox_signin_poll, "{}") == 409);
}

static void poll_pending_then_approved_saves_the_key_sealed(void) {
    tb_script(200,
              "{\"success\":true,\"data\":{\"device_code\":\"DEV-SECRET-1\",\"code\":\"ABCD-1234\","
              "\"verification_url\":\"https://torbox.app/link\",\"expires_in\":600,\"interval\":5}}");
    CHECK(call_route(webui_torbox_signin_start, "{}") == 200);

    tb_script(400, "{\"success\":false,\"error\":\"DEVICE_CODE_NOT_USED\"}");
    CHECK(call_route(webui_torbox_signin_poll, "{}") == 200);
    CHECK(has(reply_body, "\"status\":\"pending\""));
    CHECK(has(tb_request, "POST /v1/api/user/auth/device/token HTTP/1.1\r\n"));
    CHECK(has(tb_request, "{\"device_code\":\"DEV-SECRET-1\"}"));

    tb_script(200, "{\"success\":true,\"data\":\"KEY-XYZ-123\"}");
    CHECK(call_route(webui_torbox_signin_poll, "{}") == 200);
    CHECK(has(reply_body, "\"status\":\"signed_in\""));
    CHECK(!has(reply_body, KEY));

    /* The key is now saved on the PS5 and the device code is gone. */
    tb_script(404, "{}");
    CHECK(call_route(webui_torbox_signin_poll, "{}") == 409);
}

static void status_and_signout_never_return_the_key(void) {
    char key[TORBOX_KEY_MAX];
    CHECK(call_route(webui_torbox_status, "{}") == 200);
    CHECK(has(reply_body, "\"signed_in\":true"));
    CHECK(!has(reply_body, KEY));
    CHECK(torbox_key_load(key, sizeof key) > 0);
    CHECK(strcmp(key, KEY) == 0);

    CHECK(call_route(webui_torbox_signout, "{}") == 200);
    CHECK(has(reply_body, "\"signed_in\":false"));
    CHECK(torbox_key_load(key, sizeof key) == 0);
    CHECK(call_route(webui_torbox_status, "{}") == 200);
    CHECK(has(reply_body, "\"signed_in\":false"));
}

static void library_sends_the_key_in_the_header_and_returns_the_list(void) {
    const char *list = "{\"success\":true,\"data\":[{\"id\":77,\"name\":\"Game.zip\"}]}";
    char key[TORBOX_KEY_MAX];
    /* Sign in again first: the signout above cleared the key. */
    CHECK(torbox_key_save(KEY) == 0);
    CHECK(torbox_key_load(key, sizeof key) > 0);

    tb_script(200, list);
    CHECK(call_route(webui_torbox_library, "{\"kind\":\"torrents\",\"offset\":0}") == 200);
    CHECK(has(tb_request, "GET /v1/api/torrents/mylist?limit=100&offset=0 HTTP/1.1\r\n"));
    CHECK(has(tb_request, "Authorization: Bearer KEY-XYZ-123\r\n"));
    CHECK(strcmp(reply_body, list) == 0);

    /* A kind TorBox does not list is refused before any request. */
    {
        int before = tb_calls;
        CHECK(call_route(webui_torbox_library, "{\"kind\":\"rd\",\"offset\":0}") == 400);
        CHECK(tb_calls == before);
    }

    tb_script(401, "{\"success\":false,\"error\":\"AUTH_ERROR\"}");
    CHECK(call_route(webui_torbox_library, "{\"kind\":\"usenet\",\"offset\":0}") == 401);
    CHECK(has(reply_body, "Sign in again"));
}

static void download_asks_torbox_for_a_link_and_starts_the_job_with_only_that_link(void) {
    int calls_before;
    job_calls = 0;
    tb_script(200, "{\"success\":true,\"data\":\"https://cdn.example.com/f.bin?sig=1\"}");
    calls_before = tb_calls;
    CHECK(call_route(webui_torbox_download,
                     "{\"kind\":\"torrents\",\"item_id\":77,\"file_id\":3,\"dir\":\"/data/ps5upload/\","
                     "\"name\":\"f.bin\",\"overwrite\":false}") == 200);
    CHECK(tb_calls == calls_before + 1);
    CHECK(has(tb_request, "GET /v1/api/torrents/requestdl?torrent_id=77&file_id=3&redirect=false&zip_link=false "));
    CHECK(has(tb_request, "Authorization: Bearer KEY-XYZ-123\r\n"));

    CHECK(job_calls == 1);
    CHECK(job_method_ok);
    CHECK(job_op == AVA1_JOB_OP_CONSOLE_DOWNLOAD);
    CHECK(has(job_args, "\"url\":\"https://cdn.example.com/f.bin?sig=1\""));
    CHECK(has(job_args, "\"path\":\"/data/ps5upload/f.bin\""));
    CHECK(has(job_args, "\"overwrite\":false"));
    CHECK(!has(job_args, KEY));
    CHECK(has(reply_body, "{\"job\":\""));
}

static void download_refuses_a_folder_outside_the_rules_and_starts_no_job(void) {
    job_calls = 0;
    tb_script(200, "{\"success\":true,\"data\":\"https://cdn.example.com/f.bin\"}");
    CHECK(call_route(webui_torbox_download,
                     "{\"kind\":\"torrents\",\"item_id\":77,\"file_id\":3,\"dir\":\"/data/../etc\","
                     "\"name\":\"f.bin\",\"overwrite\":false}") == 400);
    CHECK(job_calls == 0);
    CHECK(!has(reply_body, KEY));
    CHECK(!has(reply_body, "cdn.example.com"));
}

int main(void) {
    char dir[] = "/tmp/webui-torbox-selftest-XXXXXX";
    static char key_file[256], sealed_file[256];
    if (!mkdtemp(dir)) {
        fprintf(stderr, "mkdtemp failed\n");
        return 1;
    }
    snprintf(sealed_file, sizeof sealed_file, "%s/key.json", dir);
    snprintf(key_file, sizeof key_file, "%s/key.bin", dir);
    torbox_key_set_paths(sealed_file, key_file);

    {
        torbox_transport t = {fake_send_recv, NULL};
        torbox_api_set_transport(&t);
    }

    signin_start_hides_the_device_code_and_untrusted_pages();
    poll_needs_a_started_signin();
    poll_pending_then_approved_saves_the_key_sealed();
    status_and_signout_never_return_the_key();
    library_sends_the_key_in_the_header_and_returns_the_list();
    download_asks_torbox_for_a_link_and_starts_the_job_with_only_that_link();
    download_refuses_a_folder_outside_the_rules_and_starts_no_job();

    torbox_key_forget();
    unlink(key_file);
    unlink(sealed_file);
    rmdir(dir);
    torbox_api_set_transport(NULL);
    if (failures) return 1;
    printf("webui_torbox_selftest: all checks passed\n");
    return 0;
}
