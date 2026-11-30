#include "http_download.h"
#include "tailnet.h"
#include "tailnet_stream.h"

#include <assert.h>
#include <stdio.h>
#include <string.h>

typedef struct {
    const char *host;
    int port;
    int https;
    const char *target;
    const char *reply;
} exchange;

struct tn_stream {
    const exchange *expected;
    size_t offset;
};

static const exchange *script;
static size_t requests, script_len;
static tn_stream connection;
static char message[HTTP_DOWNLOAD_MESSAGE_CAP];

int tn_stream_open(tn_stream **out, const char *host, int port, int https, int timeout_ms) {
    assert(requests < script_len);
    assert(timeout_ms > 0);
    const exchange *expected = &script[requests];
    requests++;
    assert(strcmp(host, expected->host) == 0 && port == expected->port && https == expected->https);
    if (strcmp(host, "blocked.test") == 0) return TN_E_ARG; /* a DNS block: 0.0.0.0 */
    if (strcmp(host, "missing.test") == 0) return TN_E_DNS;
    connection = (tn_stream){ .expected = expected };
    *out = &connection;
    return TN_OK;
}

int tn_stream_write(tn_stream *s, const void *buf, size_t len) {
    char expected[256];
    int n = snprintf(expected, sizeof expected, "GET %s HTTP/1.1\r\n", s->expected->target);
    assert(n > 0 && (size_t)n < len);
    assert(memcmp(buf, expected, (size_t)n) == 0);
    n = snprintf(expected, sizeof expected, "Host: %s", s->expected->host); /* a port may follow */
    assert(n > 0 && (size_t)n < sizeof expected && strstr(buf, expected));
    return TN_OK;
}

int tn_stream_read(tn_stream *s, void *buf, size_t len) {
    size_t left = strlen(s->expected->reply + s->offset);
    if (!left) return TN_E_IO;
    if (len > left) len = left;
    if (len > 7) len = 7; /* split CRLF, headers and body across transport reads */
    memcpy(buf, s->expected->reply + s->offset, len);
    s->offset += len;
    return (int)len;
}

void tn_stream_close(tn_stream *s) { s->expected = NULL; }

typedef struct {
    uint64_t total;
    unsigned started;
    size_t count;
    char bytes[64];
    int cancel_after_write;
} output;

static int cancelled(void *arg) {
    const output *out = arg;
    return out->cancel_after_write && out->count > 0;
}

static const char *start(void *arg, uint64_t total) {
    output *out = arg;
    out->total = total;
    out->started++;
    return NULL;
}

static const char *write_data(void *arg, const void *bytes, size_t len) {
    output *out = arg;
    assert(out->count + len < sizeof out->bytes);
    memcpy(out->bytes + out->count, bytes, len);
    out->count += len;
    return NULL;
}

static const char *run(const char *url, const exchange *steps, size_t count, output *out) {
    script = steps;
    requests = 0;
    script_len = count;
    const http_download_sink sink = { .arg = out, .cancelled = cancelled, .start = start, .write = write_data };
    const char *err = http_download(url, &sink, message);
    assert(requests == count);
    assert(connection.expected == NULL);
    return err;
}

static void test_web_pages_and_refusals(void) {
    const char *url = "http://origin.test/data";
    const char *web_page = "The link opened a web page, not a file. Use a direct download link.";
    exchange body = { "origin.test", 80, 0, "/data", NULL };
    output out;

    /* A web page by its type is refused before the sink starts. */
    body.reply = "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: 4\r\n\r\nPK..";
    out = (output){0};
    assert(strcmp(run(url, &body, 1, &out), web_page) == 0);
    assert(out.started == 0 && out.count == 0);
    body.reply = "HTTP/1.1 200 OK\r\nContent-Type: Application/XHTML+XML\r\nContent-Length: 4\r\n\r\nPK..";
    out = (output){0};
    assert(strcmp(run(url, &body, 1, &out), web_page) == 0);

    /* A web page behind a generic or missing type is found in its first bytes, none written. */
    const char *pages[] = {
        "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: 23\r\n\r\n<!DOCTYPE html><p>x</p>",
        "HTTP/1.1 200 OK\r\nContent-Length: 27\r\n\r\n\xef\xbb\xbf \r\n<html lang=en></html>",
        "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\n<HT\r\n3\r\nML>\r\n0\r\n\r\n",
    };
    for (size_t i = 0; i < sizeof pages / sizeof pages[0]; i++) {
        body.reply = pages[i];
        out = (output){0};
        const char *err = run(url, &body, 1, &out);
        assert(err && strcmp(err, web_page) == 0);
        assert(out.count == 0);
    }

    /* Other bodies, markup included, pass through whole. */
    const struct { const char *reply, *bytes; } files[] = {
        { "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: 16\r\n\r\n<?xml version=1?>", "<?xml version=1?" },
        { "HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n<svg></svg>", "<svg></svg>" },
        { "HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n<htmlfile>", "<htmlfile>" },
        { "HTTP/1.1 200 OK\r\nContent-Type: application/zip\r\nContent-Length: 6\r\n\r\n<html>", "<html>" },
        { "HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\n  \n", "  \n" },
        { "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\n<html", "<html" },
        { "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n", "" },
    };
    for (size_t i = 0; i < sizeof files / sizeof files[0]; i++) {
        body.reply = files[i].reply;
        out = (output){0};
        assert(!run(url, &body, 1, &out));
        assert(out.started == 1 && strcmp(out.bytes, files[i].bytes) == 0);
    }

    /* Refusals name the status and the server. */
    body.reply = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n";
    out = (output){0};
    assert(strcmp(run(url, &body, 1, &out),
                  "The download server refused the request (HTTP 404 from origin.test)") == 0);
    body.reply = "HTTP/1.1 403 Forbidden\r\n\r\n";
    assert(strcmp(run(url, &body, 1, &out),
                  "The download server refused the request (HTTP 403 from origin.test)") == 0);
    assert(out.started == 0);

    /* The console's own DNS decides: a blocked or unknown host is named. */
    const exchange blocked = { "blocked.test", 443, 1, "/", "" }, missing = { "missing.test", 443, 1, "/", "" };
    assert(strcmp(run("https://blocked.test/", &blocked, 1, &out),
                  "The PS5's DNS gave no usable address for blocked.test (it may be blocked)") == 0);
    assert(strcmp(run("https://missing.test/", &missing, 1, &out), "The PS5 could not resolve missing.test") == 0);
    assert(out.started == 0);
}

int main(void) {
    char policy[4201], redirect_reply[4600];
    memset(policy, 'a', sizeof policy - 1);
    policy[sizeof policy - 1] = '\0';
    int n = snprintf(redirect_reply, sizeof redirect_reply,
                     "HTTP/1.1 302 Found\r\nContent-Security-Policy: %s\r\nLocation: two\r\n\r\n", policy);
    assert(n > 0 && (size_t)n < sizeof redirect_reply);
    const exchange redirects[] = {
        { "origin.test", 80, 0, "/u/one?x=5", redirect_reply },
        { "origin.test", 80, 0, "/u/two", "HTTP/1.1 307 Temporary Redirect\r\nLocation: https://cdn.test:8443?q=6\r\n\r\n" },
        { "cdn.test", 8443, 1, "/?q=6", "HTTP/1.1 200 OK\r\nContent-Length: 6 \r\n\r\nabcdef" },
    };
    output out = {0};
    assert(!run("http://origin.test/u/one?x=5", redirects, 3, &out));
    assert(out.started == 1 && out.total == 6 && out.count == 6 && strcmp(out.bytes, "abcdef") == 0);

    const char *url = "http://origin.test/data";
    exchange body = { "origin.test", 80, 0, "/data",
        "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3 \t;test=1\r\nabc\r\n2 \r\nde\r\n0 \r\nTrailer: yes\r\n\r\n" };
    out = (output){0};
    assert(!run(url, &body, 1, &out));
    assert(out.started == 1 && out.total == 0 && out.count == 5 && strcmp(out.bytes, "abcde") == 0);

    out = (output){0};
    body.reply = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n 3\r\nabc\r\n0\r\n\r\n";
    assert(run(url, &body, 1, &out));
    assert(out.started == 1 && out.count == 0);

    out = (output){0};
    body.reply = "HTTP/1.1 200 OK\r\nContent-Length: 8\r\n\r\nshort";
    assert(run(url, &body, 1, &out));
    assert(out.started == 1 && out.count == 5);

    out = (output){0};
    body.reply = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Length: 3\r\n\r\n0\r\n\r\n";
    assert(run(url, &body, 1, &out));
    assert(out.started == 0);

    out = (output){0};
    body.reply = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n";
    assert(run(url, &body, 1, &out));
    assert(out.started == 1 && out.count == 3);

    out = (output){ .cancel_after_write = 1 };
    body.reply = "HTTP/1.1 200 OK\r\nContent-Length: 20\r\n\r\nabcdefghijklmnopqrst";
    assert(strcmp(run(url, &body, 1, &out), "cancelled") == 0);

    const exchange downgrade = { "origin.test", 443, 1, "/data",
        "HTTP/1.1 302 Found\r\nLocation: http://origin.test/data\r\n\r\n" };
    out = (output){0};
    assert(run("https://origin.test/data", &downgrade, 1, &out));
    assert(out.started == 0);
    assert(run("http://user@origin.test/", NULL, 0, &out));
    assert(run("http://origin.test/\r\nHeader: value", NULL, 0, &out));

    test_web_pages_and_refusals();
    puts("Direct download HTTP self-test passed");
    return 0;
}
