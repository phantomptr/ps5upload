/* Pure C host self-test for the connection-local WebDAV User-Agent policy.
 *
 * Only standard C and payload/smb/smbd_json.c are needed; there is no PS5, BearSSL, socket,
 * daemon, or generated AVA1 dependency. It exercises the same header functions called by
 * smb_shares.c, webui_smb.c, smbd_main.c and davfs.c: trim/validation, size boundaries and
 * truncation refusal, injection/control/non-ASCII refusal, JSON escapes and old rows,
 * WebDAV-only scope, default fallback, edit omission/reset/protocol-change behavior.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "smbd_user_agent.h"

static int g_checks;
static int g_fail;

#define CHECK(c)                                                           \
    do {                                                                   \
        g_checks++;                                                        \
        if (!(c)) {                                                        \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #c);  \
            g_fail++;                                                      \
        }                                                                  \
    } while (0)

static void expect_ua(const char *raw, size_t n, const char *want) {
    char out[SMBD_USER_AGENT_MAX + 1];
    int rc = smbd_user_agent_normalize(raw, n, out, sizeof out);
    CHECK(rc == 0);
    if (rc == 0 && (strlen(out) != strlen(want) || memcmp(out, want, strlen(want) + 1) != 0)) {
        fprintf(stderr, "normalize mismatch: want %u bytes [%s], got %u bytes [%s]\n", (unsigned)strlen(want), want,
                (unsigned)strlen(out), out);
        CHECK(0);
    }
}

static void expect_bad(const char *raw, size_t n) {
    char out[SMBD_USER_AGENT_MAX + 1];
    memset(out, 'S', sizeof out);
    CHECK(smbd_user_agent_normalize(raw, n, out, sizeof out) == -1);
    CHECK(out[0] == '\0');
}

static int json_ua(const char *json, char out[SMBD_USER_AGENT_MAX + 1]) {
    return smbd_user_agent_from_json(json, strlen(json), "user_agent", out, SMBD_USER_AGENT_MAX + 1);
}

static void expect_json(const char *json, int want_rc, const char *want) {
    char out[SMBD_USER_AGENT_MAX + 1];
    int rc = json_ua(json, out);
    CHECK(rc == want_rc);
    if (rc == want_rc && want) CHECK(strcmp(out, want) == 0);
    if (rc < 0) CHECK(out[0] == '\0');
}

static int edit_ua(const char *json, int old_webdav, const char *old, char out[SMBD_USER_AGENT_MAX + 1]) {
    return smbd_user_agent_for_edit(json, strlen(json), old_webdav, old, out, SMBD_USER_AGENT_MAX + 1);
}

static void expect_edit(const char *json, int old_webdav, const char *old, int want_rc, const char *want) {
    char out[SMBD_USER_AGENT_MAX + 1];
    int rc = edit_ua(json, old_webdav, old, out);
    CHECK(rc == want_rc);
    if (rc == want_rc) CHECK(strcmp(out, want) == 0);
    if (rc < 0) CHECK(out[0] == '\0');
}

static void test_normalize(void) {
    char out[SMBD_USER_AGENT_MAX + 1], text[SMBD_USER_AGENT_MAX + 2];
    size_t i;

    /* Empty/spaces mean "use the built-in default", not a literal blank HTTP header. */
    expect_ua("", 0, "");
    expect_ua(NULL, 0, "");
    expect_ua("      ", 6, "");
    expect_ua("  PS5 Helper/1.2 (Linux)  ", 26, "PS5 Helper/1.2 (Linux)");
    expect_ua("PS5  Helper", 11, "PS5  Helper"); /* internal spaces are data */
    CHECK(strcmp(smbd_user_agent_value(""), SMBD_USER_AGENT_DEFAULT) == 0);
    CHECK(strcmp(smbd_user_agent_value("MyAgent/7"), "MyAgent/7") == 0);

    /* Every printable non-space ASCII byte is allowed; internal spaces are covered above. */
    for (i = 0; i < 94; i++) text[i] = (char)(0x21 + i);
    text[94] = '\0';
    expect_ua(text, 94, text);
    expect_ua("~", 1, "~");
    expect_ua("A\\B \"quoted\", colon: / slash", 28, "A\\B \"quoted\", colon: / slash");

    /* 256 bytes fit with their NUL in the 257-byte field; 257 do not get truncated. */
    memset(text, 'a', SMBD_USER_AGENT_MAX);
    text[SMBD_USER_AGENT_MAX] = '\0';
    expect_ua(text, SMBD_USER_AGENT_MAX, text);
    expect_ua(text, SMBD_USER_AGENT_MAX, text);
    CHECK(smbd_user_agent_normalize_field(text, out, sizeof out) == 0 && strcmp(out, text) == 0);
    memcpy(out, "AAAAAAAA", 8);
    CHECK(smbd_user_agent_normalize(text, SMBD_USER_AGENT_MAX, out, SMBD_USER_AGENT_MAX) == -1 && out[0] == '\0');
    CHECK(smbd_user_agent_normalize(text, SMBD_USER_AGENT_MAX, out, SMBD_USER_AGENT_MAX + 1) == 0 &&
          strlen(out) == SMBD_USER_AGENT_MAX);
    text[SMBD_USER_AGENT_MAX] = 'b';
    text[SMBD_USER_AGENT_MAX + 1] = '\0';
    CHECK(smbd_user_agent_normalize(text, SMBD_USER_AGENT_MAX + 1, out, sizeof out) == -1 && out[0] == '\0');
    CHECK(smbd_user_agent_normalize_field(text, out, sizeof out) == -1 && out[0] == '\0');

    /* Space trimming happens before the length check; the result still has to fit. */
    {
        char padded[SMBD_USER_AGENT_MAX + 5];
        padded[0] = ' ';
        padded[1] = ' ';
        memset(padded + 2, 'c', SMBD_USER_AGENT_MAX);
        padded[SMBD_USER_AGENT_MAX + 2] = ' ';
        padded[SMBD_USER_AGENT_MAX + 3] = ' ';
        memset(text, 'c', SMBD_USER_AGENT_MAX);
        text[SMBD_USER_AGENT_MAX] = '\0';
        expect_ua(padded, SMBD_USER_AGENT_MAX + 4, text);
    }

    /* A missing terminator in the field is malformed, not a 257-byte string to shorten. */
    memset(text, 'x', sizeof text);
    CHECK(smbd_user_agent_normalize_field(text, out, sizeof out) == -1 && out[0] == '\0');
    CHECK(smbd_user_agent_normalize_field(NULL, out, sizeof out) == -1 && out[0] == '\0');
    CHECK(smbd_user_agent_normalize("x", 1, out, 0) == -1);
    CHECK(smbd_user_agent_normalize("x", 1, NULL, sizeof out) == -1);
}

static void test_reject_bytes(void) {
    char text[32];
    unsigned int c;

    /* C0 (including TAB, CR, LF) and DEL are refused anywhere in the value. */
    for (c = 0; c <= 0x1f; c++) {
        text[0] = 'A';
        text[1] = (char)c;
        text[2] = 'B';
        expect_bad(text, 3);
    }
    expect_bad("A\x7f" "B", 3);
    expect_bad("\x01", 1);
    expect_bad("\t", 1);
    expect_bad("\r", 1);
    expect_bad("\n", 1);
    /* Only ASCII spaces at the ends are trimmed: a leading/trailing TAB still fails above. */
    expect_bad(" \tA ", 4);
    expect_bad(" A\t ", 4);
    /* Delimiters cannot start another header line. */
    expect_bad("MyAgent/1\r\nX-Injected: yes", 26);
    expect_bad("MyAgent/1\nCookie: a=b", 21);
    expect_bad("MyAgent/1\rX-Injected: yes", 25);
    expect_bad("MyAgent/1\r\n\r\nbody", 17);
    /* An embedded NUL is a control byte, not an early terminator. */
    text[0] = 'A';
    text[1] = '\0';
    text[2] = 'B';
    expect_bad(text, 3);
    /* Non-ASCII UTF-8/raw high bytes are refused, not rewritten. */
    expect_bad("\x80", 1);
    expect_bad("\xc3\xa9", 2);
    expect_bad("\xe4\xb8\xad\xe6\x96\x87", 6);
    expect_bad("\xff", 1);
}

static void test_json(void) {
    char out[SMBD_USER_AGENT_MAX + 1], text[SMBD_USER_AGENT_MAX + 2], *json;

    /* Old saved row / old WebDAV request with no user_agent: absent is success; effective UA is default. */
    CHECK(json_ua("{\"id\":\"01234567\",\"proto\":\"webdav\",\"host\":\"nas\",\"base\":\"dav\",\"user\":\"bob\"}", out) == 0);
    CHECK(strcmp(smbd_user_agent_value(out), "ps5upload") == 0);
    expect_json("{\"proto\":\"webdavs\",\"user_agent\":null}", -1, "");
    expect_json("{\"user_agent\":\"  PS5 Helper / 2.0  \"}", 1, "PS5 Helper / 2.0");
    CHECK(json_ua("{\"user_agent\":\"\"}", out) == 1);
    CHECK(out[0] == '\0' && strcmp(smbd_user_agent_value(out), "ps5upload") == 0);
    expect_json("{\"user_agent\":\"    \"}", 1, "");
    expect_json("{\"user_agent\":\"A\\\\B \\\"quoted\\\" and \\/ slash\"}", 1, "A\\B \"quoted\" and / slash");
    expect_json("{\"user_agent\":\"\\u0050S5 \\u0041gent\"}", 1, "PS5 Agent");
    expect_json("{\"other\":\"x\",\"user_agent\":\"Other field first\"}", 1, "Other field first");

    /* The actual JSON decoder, not just normalize(): escaped controls and Unicode are rejected. */
    expect_json("{\"user_agent\":\"A\\r\\nX-Evil: 1\"}", -1, "");
    expect_json("{\"user_agent\":\"A\\r\\n\\r\\nbody\"}", -1, "");
    expect_json("{\"user_agent\":\"A\\nCookie: x=y\"}", -1, "");
    expect_json("{\"user_agent\":\"A\\tB\"}", -1, "");
    expect_json("{\"user_agent\":\"A\\bB\"}", -1, "");
    expect_json("{\"user_agent\":\"A\\fB\"}", -1, "");
    expect_json("{\"user_agent\":\"A\\u0000B\"}", -1, "");
    expect_json("{\"user_agent\":\"A\\u0001B\"}", -1, "");
    expect_json("{\"user_agent\":\"A\\u001fB\"}", -1, "");
    expect_json("{\"user_agent\":\"A\\u007fB\"}", -1, "");
    expect_json("{\"user_agent\":\"\\u4e2d\\u6587\"}", -1, "");
    expect_json("{\"user_agent\":\"\xe4\xb8\xad\xe6\x96\x87\"}", -1, "");

    /* Wrong JSON types fail for a WebDAV field. */
    expect_json("{\"user_agent\":123}", -1, "");
    expect_json("{\"user_agent\":true}", -1, "");
    expect_json("{\"user_agent\":false}", -1, "");
    expect_json("{\"user_agent\":{}}", -1, "");
    expect_json("{\"user_agent\":[]}", -1, "");

    /* Decoded limits: 256 accepted, 257 rejected; no decoded-value truncation. */
    memset(text, 'Z', SMBD_USER_AGENT_MAX);
    text[SMBD_USER_AGENT_MAX] = '\0';
    json = malloc(32 + SMBD_USER_AGENT_MAX + 2);
    CHECK(json != NULL);
    if (json) {
        snprintf(json, 32 + SMBD_USER_AGENT_MAX + 2, "{\"user_agent\":\"%s\"}", text);
        expect_json(json, 1, text);
        text[SMBD_USER_AGENT_MAX] = 'Z';
        text[SMBD_USER_AGENT_MAX + 1] = '\0';
        snprintf(json, 32 + SMBD_USER_AGENT_MAX + 2, "{\"user_agent\":\"%s\"}", text);
        expect_json(json, -1, "");
        free(json);
    }

    /* A small caller buffer gets an error, never a shortened User-Agent. */
    memset(out, 'Q', sizeof out);
    memset(text, 'Z', SMBD_USER_AGENT_MAX);
    text[SMBD_USER_AGENT_MAX] = '\0';
    json = malloc(32 + SMBD_USER_AGENT_MAX);
    CHECK(json != NULL);
    if (json) {
        snprintf(json, 32 + SMBD_USER_AGENT_MAX, "{\"user_agent\":\"%s\"}", text);
        CHECK(smbd_user_agent_from_json(json, strlen(json), "user_agent", out, SMBD_USER_AGENT_MAX) == -1);
        CHECK(out[0] == '\0');
        CHECK(smbd_user_agent_from_json(json, strlen(json), "user_agent", out, 0) == -1);
        free(json);
    }
}

static void test_protocol_scope_and_edit(void) {
    char out[SMBD_USER_AGENT_MAX + 1];

    CHECK(smbd_user_agent_proto("webdav") == 1);
    CHECK(smbd_user_agent_proto("webdavs") == 1);
    CHECK(smbd_user_agent_proto("smb") == 0);
    CHECK(smbd_user_agent_proto("ftp") == 0);
    CHECK(smbd_user_agent_proto("ftps") == 0);
    CHECK(smbd_user_agent_proto("sftp") == 0);
    CHECK(smbd_user_agent_proto("") == 0);
    CHECK(smbd_user_agent_proto(NULL) == 0);
    CHECK(smbd_user_agent_proto("WebDAV") == 0);

    CHECK(smbd_user_agent_emit("webdav", "custom") == 1);
    CHECK(smbd_user_agent_emit("webdavs", "custom") == 1);
    CHECK(smbd_user_agent_emit("webdav", "") == 0);
    CHECK(smbd_user_agent_emit("ftp", "custom") == 0);
    CHECK(smbd_user_agent_emit("smb", "custom") == 0);
    CHECK(smbd_user_agent_emit("sftp", "custom") == 0);

    /* Sanitizing a saved/check field: WebDAV trims/validates; every other protocol ignores even
     * an invalid or overlong value and clears the stored field. */
    CHECK(smbd_user_agent_for_proto("webdav", "  Mine/1  ", out, sizeof out) == 0 && strcmp(out, "Mine/1") == 0);
    CHECK(smbd_user_agent_for_proto("webdavs", "", out, sizeof out) == 0 && out[0] == '\0');
    CHECK(smbd_user_agent_for_proto("webdav", "A\r\nB", out, sizeof out) == -1 && out[0] == '\0');
    memset(out, 'K', sizeof out);
    CHECK(smbd_user_agent_for_proto("ftp", "A\r\nB", out, sizeof out) == 0 && out[0] == '\0');
    CHECK(smbd_user_agent_for_proto("ftps", "browser/1", out, sizeof out) == 0 && out[0] == '\0');
    CHECK(smbd_user_agent_for_proto("smb", "\t\xff", out, sizeof out) == 0 && out[0] == '\0');
    CHECK(smbd_user_agent_for_proto("sftp", "extra", out, sizeof out) == 0 && out[0] == '\0');
    memset(out, 'K', sizeof out);
    CHECK(smbd_user_agent_for_proto("ftp", "extra", out, sizeof out) == 0 && out[0] == '\0');

    /* New value saves (trimmed by the shared JSON helper). */
    expect_edit("{\"user_agent\":\"  New/2 \"}", 0, "", 1, "New/2");
    expect_edit("{\"user_agent\":\"  New/2 \"}", 1, "Old/1", 1, "New/2");
    /* Explicit empty or spaces reset, even while editing the same WebDAV connection. */
    expect_edit("{\"user_agent\":\"\"}", 1, "Old/1", 1, "");
    expect_edit("{\"user_agent\":\"    \"}", 1, "Old/1", 1, "");
    CHECK(strcmp(smbd_user_agent_value(""), "ps5upload") == 0);
    /* Omitted on a same-WebDAV edit preserves the old value. */
    expect_edit("{\"proto\":\"webdav\",\"host\":\"nas\"}", 1, "Old/1", 0, "Old/1");
    /* An old row without a value decodes to default; the edit preserves that default. */
    expect_edit("{\"proto\":\"webdav\",\"host\":\"nas\"}", 1, "", 0, "");
    /* Omitted with no old connection (new connection), old non-WebDAV, or protocol change clear. */
    expect_edit("{\"proto\":\"webdav\",\"host\":\"nas\"}", 0, "", 0, "");
    expect_edit("{\"proto\":\"webdav\",\"host\":\"nas\"}", 0, "Old/1", 0, "");
    expect_edit("{\"proto\":\"webdavs\",\"host\":\"nas\"}", 0, "Old/1", 0, "");
    /* Invalid request values fail rather than preserving or truncating; saved junk is refused too. */
    expect_edit("{\"user_agent\":\"A\\r\\nX-Evil: 1\"}", 1, "Old/1", -1, "");
    expect_edit("{\"user_agent\":\"\\u4e2d\"}", 1, "Old/1", -1, "");
    expect_edit("{\"user_agent\":42}", 1, "Old/1", -1, "");
    expect_edit("{\"proto\":\"webdav\"}", 1, "Bad\r\nSaved", -1, "");

    /* Non-WebDAV fields are ignored even if the raw request has an invalid value. Models the
     * save_core/conn_from guard: only WebDAV reaches for_edit/from_json; check then clears. */
    CHECK(smbd_user_agent_for_proto("ftp", "whatever\r\nbad", out, sizeof out) == 0 && out[0] == '\0');
}

static void test_pan_host(void) {
    CHECK(smbd_user_agent_pan_host("d.pcs.baidu.com") && smbd_user_agent_pan_host("allall02.baidupcs.com"));
    CHECK(smbd_user_agent_pan_host("baidupcs.com") && !smbd_user_agent_pan_host("notbaidupcs.com"));
    CHECK(!smbd_user_agent_pan_host("baidupcs.com.example.org") && !smbd_user_agent_pan_host("pan.baidu.com"));
    CHECK(!smbd_user_agent_pan_host("") && !smbd_user_agent_pan_host(NULL));
    CHECK(!strcmp(smbd_user_agent_for_host("", "d.pcs.baidu.com"), "pan.baidu.com"));
    CHECK(!strcmp(smbd_user_agent_for_host(NULL, "nas.local"), "ps5upload"));
    CHECK(!strcmp(smbd_user_agent_for_host("Mine/1.0", "d.pcs.baidu.com"), "Mine/1.0"));
}

int main(void) {
    test_pan_host();
    test_normalize();
    test_reject_bytes();
    test_json();
    test_protocol_scope_and_edit();
    if (g_fail) {
        fprintf(stderr, "user agent self-test: %d of %d checks FAILED\n", g_fail, g_checks);
        return 1;
    }
    printf("user agent self-test: ok (%d checks)\n", g_checks);
    return 0;
}
