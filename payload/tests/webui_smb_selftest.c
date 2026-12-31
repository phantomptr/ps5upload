/* Host self-test: the console page's network-share routes (src/webui_smb.c) and saved-share storage
 * (src/smb_shares.c), against a fake SMB daemon. Checks that a password never comes back to the page
 * or sits in the file as text, that an edit without a password keeps the saved one, and that copies
 * are held to the helper's own read / write policy. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "ava1_data.h"
#include "path_policy.h"
#include "smb_client.h"
#include "smb_shares.h"
#include "smbd_json.h"
#include "webui_smb.h"
#include "webui_settings.h"
#include "leases.h"

static int g_fail;
#define CHECK(c)                                                         \
    do {                                                                 \
        if (!(c)) {                                                      \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #c); \
            g_fail++;                                                    \
        }                                                                \
    } while (0)

/* ---- stubs ---- */

/* The lease runtime is the console's; the table itself (leases.c) is linked as it is. */
static int g_smb_notes;
static char g_note_write[1100], g_note_read[1100];
void lease_runtime_smb_note(const char *job_id, const char *read_key, const char *write_key, const char *change_key,
                            const char *label) {
    (void)job_id;
    (void)change_key;
    (void)label;
    g_smb_notes++;
    snprintf(g_note_read, sizeof g_note_read, "%s", read_key);
    snprintf(g_note_write, sizeof g_note_write, "%s", write_key);
}

static int g_status;
static char g_body[65536];

void webui_send(int fd, int status, const char *ctype, const void *body, size_t len) {
    (void)fd;
    (void)ctype;
    g_status = status;
    if (len >= sizeof g_body) len = sizeof g_body - 1;
    memcpy(g_body, body, len);
    g_body[len] = '\0';
}

void webui_send_json(int fd, int status, const char *json) { webui_send(fd, status, "application/json", json, strlen(json)); }

static char g_req[65536];
static const char *g_next_reply; /* NULL: a canned answer by op */
static int g_daemon_up = 1;

unsigned char smbd_elf[1];
unsigned int smbd_elf_len = 0;

int smbc_request(const char *fields, size_t len, int timeout_ms, int may_start, char **reply, char *err, size_t err_cap) {
    char op[16] = "";
    char wrapped[65600];
    const char *r;
    (void)timeout_ms;
    if (len >= sizeof g_req) len = sizeof g_req - 1;
    memcpy(g_req, fields, len);
    g_req[len] = '\0';
    if (!g_daemon_up && !may_start) {
        snprintf(err, err_cap, "smb_daemon_not_running");
        return -1;
    }
    snprintf(wrapped, sizeof wrapped, "{%s}", g_req);
    sj_str(wrapped, strlen(wrapped), "op", op, sizeof op);
    if (g_next_reply) r = g_next_reply;
    else if (!strcmp(op, "probe")) r = "{\"ok\":true,\"dialect\":\"3.1.1\",\"free\":100}";
    else if (!strcmp(op, "list")) r = "{\"entries\":[{\"name\":\"游戏\",\"kind\":\"dir\",\"size\":0,\"mtime\":1}],\"more\":false,\"next\":1,\"total\":1}";
    else if (!strcmp(op, "stat")) r = "{\"error\":\"not_found\"}";
    else if (!strcmp(op, "copy") || !strcmp(op, "remove")) r = "{\"job\":\"0123456789abcdef0123456789abcdef\"}";
    else if (!strcmp(op, "shares")) r = "{\"shares\":[{\"name\":\"Media\",\"remark\":\"\"}]}";
    else r = "{\"ok\":true}";
    *reply = strdup(r);
    return 0;
}

static int allow_write(const char *p) { return strncmp(p, "/data/", 6) == 0 || strncmp(p, "/mnt/usb0/", 10) == 0; }
static int allow_read(const char *p, int unsafe) {
    (void)unsafe;
    return allow_write(p) || strncmp(p, "/system/", 8) == 0;
}
static ava1_data_cfg_t g_cfg;
const ava1_data_cfg_t *ava1_data_cfg(void) { return &g_cfg; }
int path_in_protected(const char *p) { return strncmp(p, "/data/ps5upload/ava", 19) == 0; }
int path_tree_op_refused(const char *p) { return path_in_protected(p) || !strcmp(p, "/data") || !strcmp(p, "/"); }

/* ---- helpers ---- */

static char g_dir[256], g_file[300], g_key[300];

static void call(void (*fn)(const char *, size_t, uint8_t *, int), const char *body) {
    g_status = 0;
    g_body[0] = '\0';
    fn(body, strlen(body), NULL, 1);
}

static int file_has(const char *needle) {
    char buf[65536];
    FILE *f = fopen(g_file, "rb");
    size_t n;
    if (!f) return 0;
    n = fread(buf, 1, sizeof buf - 1, f);
    fclose(f);
    buf[n] = '\0';
    return strstr(buf, needle) != NULL;
}

static void id_of(const char *json, char id[16]) {
    const char *p = strstr(json, "\"id\":\"");
    id[0] = '\0';
    if (p) {
        memcpy(id, p + 6, 8);
        id[8] = '\0';
    }
}

/* ---- tests ---- */

static void t_save_list_remove(void) {
    char id[16], body[512];
    call(webui_smb_save, "{\"server\":\"smb://192.168.1.10/Media/Games\",\"share\":\"\",\"user\":\"bob\","
                         "\"password\":\"hunter2-秘密\",\"domain\":\"\",\"name\":\"\"}");
    CHECK(g_status == 200);
    CHECK(strstr(g_body, "\"has_password\":true") != NULL);
    CHECK(strstr(g_body, "hunter2") == NULL);
    CHECK(strstr(g_body, "\"share\":\"Media\"") != NULL);
    CHECK(strstr(g_body, "\"start_path\":\"Games\"") != NULL);
    CHECK(strstr(g_body, "\"dialect\":\"3.1.1\"") != NULL);
    CHECK(strstr(g_req, "\"password\":\"hunter2-秘密\"") != NULL); /* the probe signed in with it */
    CHECK(strstr(g_req, "\"path\":\"Games\"") != NULL);
    CHECK(!file_has("hunter2"));
    CHECK(file_has("\"secret\":\""));
    {
        struct stat st;
        CHECK(stat(g_file, &st) == 0 && (st.st_mode & 0077) == 0);
        CHECK(stat(g_key, &st) == 0 && (st.st_mode & 0077) == 0);
    }
    id_of(g_body, id);
    CHECK(strlen(id) == 8);

    call(webui_smb_shares, "{}");
    CHECK(g_status == 200 && strstr(g_body, id) && !strstr(g_body, "hunter2"));
    CHECK(strstr(g_body, "\"path\":\"smb://") != NULL);

    /* edit without a password: the saved one is used for the sign-in and kept */
    snprintf(body, sizeof body,
             "{\"id\":\"%s\",\"server\":\"192.168.1.10\",\"share\":\"Media\",\"user\":\"bob\",\"name\":\"NAS\"}", id);
    call(webui_smb_save, body);
    CHECK(g_status == 200 && strstr(g_body, "\"name\":\"NAS\"") && strstr(g_body, "\"has_password\":true"));
    CHECK(strstr(g_req, "\"password\":\"hunter2-秘密\"") != NULL);
    /* another user: the old password is not carried over */
    snprintf(body, sizeof body, "{\"id\":\"%s\",\"server\":\"192.168.1.10\",\"share\":\"Media\",\"user\":\"eve\"}", id);
    call(webui_smb_save, body);
    CHECK(g_status == 200 && strstr(g_body, "\"has_password\":false"));
    CHECK(strstr(g_req, "\"password\":\"\"") != NULL);

    /* a refused sign-in: 403 (never 401), nothing saved */
    g_next_reply = "{\"error\":\"smb_auth\",\"detail\":\"STATUS_LOGON_FAILURE\"}";
    call(webui_smb_save, "{\"server\":\"10.0.0.9\",\"share\":\"x\",\"user\":\"a\",\"password\":\"b\"}");
    g_next_reply = NULL;
    CHECK(g_status == 403 && strstr(g_body, "smb_auth"));
    call(webui_smb_shares, "{}");
    CHECK(strstr(g_body, "10.0.0.9") == NULL);

    /* refused fields */
    call(webui_smb_save, "{\"server\":\"smb://u:p@nas/x\",\"share\":\"x\"}");
    CHECK(g_status == 400 && strstr(g_body, "bad_host"));
    call(webui_smb_save, "{\"server\":\"nas\",\"share\":\"IPC$\"}");
    CHECK(g_status == 400 && strstr(g_body, "bad_share"));
    call(webui_smb_save, "{\"server\":\"nas\",\"share\":\"x\",\"start_path\":\"../etc\"}");
    CHECK(g_status == 400 && strstr(g_body, "bad_path"));
    call(webui_smb_save, "{\"id\":\"deadbeef\",\"server\":\"nas\",\"share\":\"x\"}");
    CHECK(g_status == 404);

    snprintf(body, sizeof body, "{\"id\":\"%s\"}", id);
    call(webui_smb_remove, body);
    CHECK(g_status == 200);
    call(webui_smb_remove, body);
    CHECK(g_status == 404);
    call(webui_smb_shares, "{}");
    CHECK(strcmp(g_body, "{\"shares\":[],\"protocols\":[\"smb\",\"ftp\",\"ftps\",\"webdav\",\"webdavs\",\"sftp\"]}") == 0);
}

static int src_file_has(const char *needle) {
    char path[400], buf[65536];
    FILE *f;
    size_t n;
    snprintf(path, sizeof path, "%s/sources.jsonl", g_dir);
    f = fopen(path, "rb");
    if (!f) return 0;
    n = fread(buf, 1, sizeof buf - 1, f);
    fclose(f);
    buf[n] = '\0';
    return strstr(buf, needle) != NULL;
}

/* FTP, FTPS and WebDAV servers: their own file, their fields to the daemon, the certificate prompt. */
static void t_sources(void) {
    char id[16], id2[16], body[1024], host[64], path[256];
    uint16_t port;
    char *out = malloc(65536);
    int n;
    /* the address as typed */
    CHECK(smb_parse_source_server("ftps://nas:2121/Games/PS5", "ftps", host, sizeof host, &port, path, sizeof path) == 0 &&
          !strcmp(host, "nas") && port == 2121 && !strcmp(path, "Games/PS5"));
    CHECK(smb_parse_source_server("https://[fe80::1]:5006/remote.php/dav/files/me/", "webdavs", host, sizeof host, &port, path,
                                  sizeof path) == 0 &&
          !strcmp(host, "fe80::1") && port == 5006 && !strcmp(path, "remote.php/dav/files/me"));
    CHECK(smb_parse_source_server("davs://nas/My%20Games", "webdavs", host, sizeof host, &port, path, sizeof path) == 0 &&
          !strcmp(path, "My Games") && port == 0);
    CHECK(smb_parse_source_server("192.168.1.5", "ftp", host, sizeof host, &port, path, sizeof path) == 0 && port == 0 && !path[0]);
    CHECK(smb_parse_source_server("https://nas/dav", "webdav", host, sizeof host, &port, path, sizeof path) == -1);
    CHECK(smb_parse_source_server("ftp://u:p@nas", "ftp", host, sizeof host, &port, path, sizeof path) == -1);
    CHECK(smb_parse_source_server("ftp://nas/../etc", "ftp", host, sizeof host, &port, path, sizeof path) == -1);
    CHECK(smb_parse_source_server("ftp://nas:0", "ftp", host, sizeof host, &port, path, sizeof path) == -1);

    /* a TLS server seen for the first time: 409 with what to trust, nothing saved */
    g_next_reply = "{\"error\":\"host_key_unknown\",\"fingerprint\":\"SHA256:IPGPfgaBCQV+56DiXrGL9CaCb3a4DnYKfjVhyFHnA8o\","
                   "\"subject\":\"nas.local\",\"issuer\":\"nas.local\",\"not_after\":1798881141}";
    call(webui_smb_save, "{\"proto\":\"ftps\",\"server\":\"ftps://nas/Games\",\"user\":\"t\",\"password\":\"pw-ftp\"}");
    CHECK(g_status == 409 && strstr(g_body, "host_key_unknown") && strstr(g_body, "SHA256:IPGP") && strstr(g_body, "nas.local"));
    CHECK(strstr(g_req, "\"proto\":\"ftps\"") && strstr(g_req, "\"port\":21") && strstr(g_req, "\"host_key\":\"\"") &&
          strstr(g_req, "\"path\":\"Games\""));
    /* the PC's refusal carries the same fields */
    n = webui_smb_pc_save("{\"proto\":\"ftps\",\"server\":\"nas\"}", 31, out, 65536);
    CHECK(n > 0 && strstr(out, "\"err\":\"host_key_unknown\"") && strstr(out, "\"fingerprint\":\"SHA256:IPGP") &&
          strstr(out, "\"not_after\":1798881141"));
    g_next_reply = NULL;
    /* trusted: saved in sources.jsonl, never in shares.jsonl */
    call(webui_smb_save, "{\"proto\":\"ftps\",\"server\":\"ftps://nas/Games\",\"user\":\"t\",\"password\":\"pw-ftp\","
                         "\"host_key\":\"SHA256:IPGPfgaBCQV+56DiXrGL9CaCb3a4DnYKfjVhyFHnA8o\",\"from_root\":true}");
    CHECK(g_status == 200 && strstr(g_body, "\"proto\":\"ftps\"") && strstr(g_body, "\"start_path\":\"Games\"") &&
          strstr(g_body, "\"from_root\":true") && strstr(g_body, "\"host_key\":\"SHA256:IPGP") && !strstr(g_body, "pw-ftp"));
    CHECK(strstr(g_req, "\"from_root\":true"));
    id_of(g_body, id);
    CHECK(src_file_has(id) && src_file_has("\"proto\":\"ftps\"") && !src_file_has("pw-ftp") && !file_has(id));
    /* an edit without password or fingerprint keeps both */
    snprintf(body, sizeof body, "{\"id\":\"%s\",\"proto\":\"ftps\",\"server\":\"nas\",\"user\":\"t\",\"name\":\"Box\"}", id);
    call(webui_smb_save, body);
    CHECK(g_status == 200 && strstr(g_req, "\"password\":\"pw-ftp\"") && strstr(g_req, "\"host_key\":\"SHA256:IPGP"));
    /* another port: the certificate is asked about again */
    snprintf(body, sizeof body, "{\"id\":\"%s\",\"proto\":\"ftps\",\"server\":\"nas:990\",\"user\":\"t\"}", id);
    call(webui_smb_save, body);
    CHECK(g_status == 200 && strstr(g_req, "\"port\":990") && strstr(g_req, "\"host_key\":\"\""));
    /* ... and the saved password is not sent to whatever listens on the new port */
    CHECK(!strstr(g_req, "pw-ftp"));
    /* WebDAV: a URL's path is the DAV root; an http server never keeps a fingerprint */
    call(webui_smb_save, "{\"proto\":\"webdav\",\"server\":\"http://nas:8080/remote.php/dav/files/me\",\"user\":\"t\","
                         "\"password\":\"pw-dav\",\"host_key\":\"SHA256:IPGPfgaBCQV+56DiXrGL9CaCb3a4DnYKfjVhyFHnA8o\"}");
    CHECK(g_status == 200 && strstr(g_body, "\"base\":\"remote.php/dav/files/me\"") && strstr(g_body, "\"port\":8080") &&
          strstr(g_body, "\"host_key\":\"\"") && strstr(g_req, "\"base\":\"remote.php/dav/files/me\""));
    id_of(g_body, id2);
    /* refusals */
    call(webui_smb_save, "{\"proto\":\"nfs\",\"server\":\"nas\"}");
    CHECK(g_status == 400 && strstr(g_body, "bad_proto"));
    call(webui_smb_save, "{\"proto\":\"webdav\",\"server\":\"https://nas\"}");
    CHECK(g_status == 400 && strstr(g_body, "bad_host"));
    call(webui_smb_save, "{\"proto\":\"ftps\",\"server\":\"nas\",\"host_key\":\"MD5:xx\"}");
    CHECK(g_status == 400 && strstr(g_body, "bad_host_key"));
    call(webui_smb_discover, "{\"proto\":\"ftp\",\"server\":\"nas\"}");
    CHECK(g_status == 400 && strstr(g_body, "bad_proto"));
    /* the list: both kinds, with the protocols this helper can save */
    call(webui_smb_shares, "{}");
    CHECK(g_status == 200 && strstr(g_body, id) && strstr(g_body, id2) && strstr(g_body, "\"protocols\":[") && !strstr(g_body, "pw-"));
    /* a route on the server: its fields go to the daemon; a changed certificate is 409 with it */
    g_next_reply = "{\"error\":\"host_key_changed\",\"fingerprint\":\"SHA256:vQGpiePG4JV497u9RooyuqDlCo2OOZvCdi2JbvlL6mQ\"}";
    snprintf(body, sizeof body, "{\"path\":\"smb://%s/Games\"}", id);
    call(webui_smb_list, body);
    g_next_reply = NULL;
    CHECK(g_status == 409 && strstr(g_body, "host_key_changed") && strstr(g_body, "SHA256:vQGp"));
    CHECK(strstr(g_req, "\"op\":\"list\"") && strstr(g_req, "\"proto\":\"ftps\"") && strstr(g_req, "\"from_root\":true"));
    /* an SMB request stays as it was: no proto */
    snprintf(body, sizeof body, "{\"id\":\"%s\"}", id);
    call(webui_smb_remove, body);
    CHECK(g_status == 200 && !src_file_has(id));
    snprintf(body, sizeof body, "{\"id\":\"%s\"}", id2);
    call(webui_smb_remove, body);
    CHECK(g_status == 200);
    free(out);
}

/* SFTP: a user, a password or a private key; the key is sealed in sources.jsonl like the password,
 * goes to the daemon as "ssh_key" and never back to the page; an edit keeps or drops it. */
static void t_sftp(void) {
    static const char key[] = "-----BEGIN OPENSSH PRIVATE KEY-----\\nb3BlbnNzaC1rZXktdjEAAAAA-secret-key-body\\n" /* gitleaks:allow (a made-up key) */
                              "-----END OPENSSH PRIVATE KEY-----\\n";
    char id[16], body[2048], host[64], path[256];
    uint16_t port;
    CHECK(smb_parse_source_server("sftp://nas:2222/games", "sftp", host, sizeof host, &port, path, sizeof path) == 0 &&
          !strcmp(host, "nas") && port == 2222 && !strcmp(path, "games"));
    CHECK(smb_parse_source_server("ftp://nas", "sftp", host, sizeof host, &port, path, sizeof path) == -1);
    /* first contact: 409 with the server key's fingerprint, nothing saved */
    g_next_reply = "{\"error\":\"host_key_unknown\",\"fingerprint\":\"SHA256:AmnfRP8Bn/M0+9xuk13/6FyOjiBEKt7tVZNpd7a71CE\"}";
    snprintf(body, sizeof body, "{\"proto\":\"sftp\",\"server\":\"sftp://nas/games\",\"user\":\"amy\",\"ssh_key\":\"%s\"}", key);
    call(webui_smb_save, body);
    g_next_reply = NULL;
    CHECK(g_status == 409 && strstr(g_body, "SHA256:Amnf") && !strstr(g_body, "secret-key-body"));
    CHECK(strstr(g_req, "\"proto\":\"sftp\"") && strstr(g_req, "\"port\":22") && strstr(g_req, "secret-key-body") &&
          strstr(g_req, "\"ssh_key\":"));
    /* trusted: saved with the key sealed, has_key, never the key itself */
    snprintf(body, sizeof body,
             "{\"proto\":\"sftp\",\"server\":\"sftp://nas/games\",\"user\":\"amy\",\"from_root\":true,\"ssh_key\":\"%s\","
             "\"host_key\":\"SHA256:AmnfRP8Bn/M0+9xuk13/6FyOjiBEKt7tVZNpd7a71CE\"}",
             key);
    call(webui_smb_save, body);
    CHECK(g_status == 200 && strstr(g_body, "\"proto\":\"sftp\"") && strstr(g_body, "\"has_key\":true") &&
          strstr(g_body, "\"from_root\":true") && !strstr(g_body, "secret-key-body"));
    id_of(g_body, id);
    CHECK(src_file_has(id) && src_file_has("\"key_secret\"") && !src_file_has("secret-key-body") && !file_has(id));
    /* browsing sends the key to the daemon */
    snprintf(body, sizeof body, "{\"path\":\"smb://%s/games\"}", id);
    call(webui_smb_list, body);
    CHECK(strstr(g_req, "secret-key-body") && strstr(g_req, "\"host_key\":\"SHA256:Amnf"));
    /* an edit without a key keeps it; drop_key forgets it (and then a password is needed) */
    snprintf(body, sizeof body, "{\"id\":\"%s\",\"proto\":\"sftp\",\"server\":\"nas\",\"user\":\"amy\",\"name\":\"Box\"}", id);
    call(webui_smb_save, body);
    CHECK(g_status == 200 && strstr(g_req, "secret-key-body") && strstr(g_body, "\"has_key\":true"));
    snprintf(body, sizeof body, "{\"id\":\"%s\",\"proto\":\"sftp\",\"server\":\"nas\",\"user\":\"amy\",\"drop_key\":true}", id);
    call(webui_smb_save, body);
    CHECK(g_status == 400 && strstr(g_body, "bad_password"));
    snprintf(body, sizeof body,
             "{\"id\":\"%s\",\"proto\":\"sftp\",\"server\":\"nas\",\"user\":\"amy\",\"drop_key\":true,\"password\":\"pw-s\"}", id);
    call(webui_smb_save, body);
    CHECK(g_status == 200 && strstr(g_body, "\"has_key\":false") && !strstr(g_req, "secret-key-body") && !src_file_has("key_secret"));
    /* not a key: refused before any call */
    call(webui_smb_save, "{\"proto\":\"sftp\",\"server\":\"nas\",\"user\":\"amy\",\"ssh_key\":\"hello\"}");
    CHECK(g_status == 400 && strstr(g_body, "bad_key"));
    snprintf(body, sizeof body, "{\"id\":\"%s\"}", id);
    call(webui_smb_remove, body);
    CHECK(g_status == 200 && !src_file_has(id));
}

/* The PC app's smb.shares_* and the Library's scan route (#498). */
static void t_pc_and_library(void) {
    char *out = malloc(65536), id[16], body[512];
    int n;
    n = webui_smb_pc_save("{\"server\":\"nas\",\"share\":\"Games\",\"user\":\"amy\",\"password\":\"pw-秘\",\"start_path\":\"PS5\"}",
                          strlen("{\"server\":\"nas\",\"share\":\"Games\",\"user\":\"amy\",\"password\":\"pw-秘\",\"start_path\":\"PS5\"}"), out,
                          65536);
    CHECK(n > 0 && strncmp(out, "{\"ok\":true,\"share\":{", 20) == 0 && strstr(out, "\"dialect\":\"3.1.1\""));
    CHECK(strstr(out, "pw-") == NULL && strstr(out, "\"has_password\":true"));
    id_of(out, id);
    CHECK(strlen(id) == 8);
    n = webui_smb_pc_list(out, 65536);
    CHECK(n > 0 && strstr(out, "{\"ok\":true,\"shares\":[") == out && strstr(out, id) && !strstr(out, "pw-") &&
          strstr(out, "\"max\":16") && strstr(out, "\"protocols\":[\"smb\""));
    /* a refused sign-in: the daemon's token (and detail) as the method's refusal */
    g_next_reply = "{\"error\":\"smb_auth\",\"detail\":\"STATUS_LOGON_FAILURE\"}";
    n = webui_smb_pc_save("{\"server\":\"nas\",\"share\":\"x\"}", 29, out, 65536);
    g_next_reply = NULL;
    CHECK(n > 0 && strstr(out, "\"ok\":false") && strstr(out, "\"err\":\"smb_auth\"") && strstr(out, "LOGON_FAILURE"));
    n = webui_smb_pc_save("{\"server\":\"u:p@nas\",\"share\":\"x\"}", 32, out, 65536);
    CHECK(n > 0 && strstr(out, "\"err\":\"bad_host\""));

    /* the library scan: a share walks its start folder with its sign-in; the console its drives */
    snprintf(body, sizeof body, "{\"source\":\"%s\"}", id);
    g_next_reply = "{\"job\":\"0123456789abcdef0123456789abcdef\"}";
    call(webui_library_scan, body);
    CHECK(g_status == 200 && strstr(g_body, "\"job\""));
    CHECK(strstr(g_req, "\"op\":\"scan\"") && strstr(g_req, "\"path\":\"PS5\"") && strstr(g_req, "\"password\":\"pw-秘\"") &&
          strstr(g_req, "\"share\":\"Games\""));
    call(webui_library_scan, "{\"source\":\"console\"}");
    CHECK(g_status == 200 && strstr(g_req, "\"local\":true") && !strstr(g_req, "password"));
    g_next_reply = NULL;
    call(webui_library_scan, "{\"source\":\"deadbeef\"}");
    CHECK(g_status == 404 && strstr(g_body, "unknown_share"));
    call(webui_library_scan, "{\"source\":\"../etc\"}");
    CHECK(g_status == 404);
    call(webui_library_scan, "{}");
    CHECK(g_status == 400 && strstr(g_body, "bad_source"));

    snprintf(body, sizeof body, "{\"id\":\"%s\"}", id);
    n = webui_smb_pc_remove(body, strlen(body), out, 65536);
    CHECK(n > 0 && strcmp(out, "{\"ok\":true}") == 0);
    n = webui_smb_pc_remove(body, strlen(body), out, 65536);
    CHECK(n > 0 && strstr(out, "\"err\":\"unknown_share\""));
    free(out);
}

static void t_paths_and_copy(void) {
    char id[16], body[512];
    call(webui_smb_save, "{\"server\":\"nas\",\"share\":\"Media\",\"user\":\"\",\"password\":\"\"}");
    CHECK(g_status == 200);
    id_of(g_body, id);

    snprintf(body, sizeof body, "{\"path\":\"smb://%s/游戏\",\"offset\":0,\"limit\":50}", id);
    call(webui_smb_list, body);
    CHECK(g_status == 200 && strstr(g_body, "游戏"));
    CHECK(strstr(g_req, "\"op\":\"list\"") && strstr(g_req, "\"path\":\"游戏\"") && strstr(g_req, "\"limit\":50"));
    call(webui_smb_list, "{\"path\":\"smb://00000000/\"}");
    CHECK(g_status == 404 && strstr(g_body, "unknown_share"));
    call(webui_smb_list, "{\"path\":\"/data\"}");
    CHECK(g_status == 400);
    snprintf(body, sizeof body, "{\"path\":\"smb://%s/a/../b\"}", id);
    call(webui_smb_list, body);
    CHECK(g_status == 400);

    snprintf(body, sizeof body, "{\"path\":\"smb://%s/x.bin\",\"missing_ok\":true}", id);
    call(webui_smb_stat, body);
    CHECK(g_status == 200 && strcmp(g_body, "{\"missing\":true}") == 0);
    snprintf(body, sizeof body, "{\"path\":\"smb://%s/x.bin\"}", id);
    call(webui_smb_stat, body);
    CHECK(g_status == 404);

    /* down: to an allowed console folder */
    snprintf(body, sizeof body, "{\"src\":\"smb://%s/Games/中文\",\"dest\":\"/data/ps5upload-smb-test/中文\"}", id);
    call(webui_smb_copy, body);
    CHECK(g_status == 200 && strstr(g_body, "\"job\""));
    CHECK(strstr(g_req, "\"dir\":\"down\"") && strstr(g_req, "\"src\":\"Games/中文\"") &&
          strstr(g_req, "\"dest\":\"/data/ps5upload-smb-test/中文\"") && strstr(g_req, "\"overwrite\":false"));
    /* up: from a readable console path */
    snprintf(body, sizeof body, "{\"src\":\"/system/x\",\"dest\":\"smb://%s/x\",\"overwrite\":true}", id);
    call(webui_smb_copy, body);
    CHECK(g_status == 200 && strstr(g_req, "\"dir\":\"up\"") && strstr(g_req, "\"overwrite\":true"));
    /* refused */
    snprintf(body, sizeof body, "{\"src\":\"smb://%s/x\",\"dest\":\"/system/x\"}", id);
    call(webui_smb_copy, body);
    CHECK(g_status == 403 && strstr(g_body, "path_not_allowed"));
    snprintf(body, sizeof body, "{\"src\":\"smb://%s/x\",\"dest\":\"/data/ps5upload/ava/x\"}", id);
    call(webui_smb_copy, body);
    CHECK(g_status == 403);
    snprintf(body, sizeof body, "{\"src\":\"smb://%s/x\",\"dest\":\"/data/../system/x\"}", id);
    call(webui_smb_copy, body);
    CHECK(g_status == 403);
    snprintf(body, sizeof body, "{\"src\":\"smb://%s/x\",\"dest\":\"smb://%s/y\"}", id, id);
    call(webui_smb_copy, body);
    CHECK(g_status == 400);
    call(webui_smb_copy, "{\"src\":\"/data/a\",\"dest\":\"/data/b\"}");
    CHECK(g_status == 400);
    snprintf(body, sizeof body, "{\"src\":\"smb://%s/\",\"dest\":\"/data/all\"}", id);
    call(webui_smb_copy, body);
    CHECK(g_status == 400);

    snprintf(body, sizeof body, "{\"path\":\"smb://%s/old\"}", id);
    call(webui_smb_delete, body);
    CHECK(g_status == 200 && strstr(g_req, "\"op\":\"remove\""));
    snprintf(body, sizeof body, "{\"path\":\"smb://%s/\"}", id);
    call(webui_smb_delete, body);
    CHECK(g_status == 400);

    /* a Replace's swap: inside one folder of one share */
    snprintf(body, sizeof body, "{\"from\":\"smb://%s/Games/G\",\"to\":\"smb://%s/Games/G.ps5u-old\"}", id, id);
    call(webui_smb_rename, body);
    CHECK(g_status == 200 && strstr(g_req, "\"op\":\"rename\"") && strstr(g_req, "\"path\":\"Games/G\"") &&
          strstr(g_req, "\"to\":\"Games/G.ps5u-old\""));
    snprintf(body, sizeof body, "{\"from\":\"smb://%s/G\",\"to\":\"smb://%s/G.ps5u-new\"}", id, id);
    call(webui_smb_rename, body);
    CHECK(g_status == 200 && strstr(g_req, "\"path\":\"G\"") && strstr(g_req, "\"to\":\"G.ps5u-new\""));
    snprintf(body, sizeof body, "{\"from\":\"smb://%s/Games/G\",\"to\":\"smb://%s/Other/G\"}", id, id);
    call(webui_smb_rename, body);
    CHECK(g_status == 400 && strstr(g_body, "bad_path")); /* another folder */
    snprintf(body, sizeof body, "{\"from\":\"smb://%s/\",\"to\":\"smb://%s/G\"}", id, id);
    call(webui_smb_rename, body);
    CHECK(g_status == 400); /* the share's top */
    snprintf(body, sizeof body, "{\"from\":\"smb://%s/G\",\"to\":\"smb://ffffffff/G\"}", id);
    call(webui_smb_rename, body);
    CHECK(g_status == 400 && strstr(g_body, "bad_to")); /* another share */
    snprintf(body, sizeof body, "{\"from\":\"smb://%s/G\",\"to\":\"/data/G\"}", id);
    call(webui_smb_rename, body);
    CHECK(g_status == 400 && strstr(g_body, "bad_to")); /* off the share */
    call(webui_smb_rename, "{\"from\":\"/data/a\",\"to\":\"/data/b\"}");
    CHECK(g_status == 400 && strstr(g_body, "bad_from"));
    g_next_reply = "{\"error\":\"exists\"}";
    snprintf(body, sizeof body, "{\"from\":\"smb://%s/G\",\"to\":\"smb://%s/H\"}", id, id);
    call(webui_smb_rename, body);
    CHECK(g_status == 409 && strstr(g_body, "exists")); /* never over something */
    g_next_reply = NULL;

    /* jobs never start the daemon */
    g_daemon_up = 0;
    call(webui_smb_job, "{\"job\":\"0123456789abcdef0123456789abcdef\"}");
    CHECK(g_status == 404 && strstr(g_body, "unknown_job"));
    call(webui_smb_jobs, "{}");
    CHECK(g_status == 200 && strcmp(g_body, "{\"jobs\":[]}") == 0);
    g_daemon_up = 1;
    call(webui_smb_job, "{\"job\":\"nothex\"}");
    CHECK(g_status == 400);

    snprintf(body, sizeof body, "{\"id\":\"%s\"}", id);
    call(webui_smb_remove, body);
}

/* Streamed installs carry the same configured WebDAV connection count as copies. The daemon uses
 * it only for WebDAV with read-ahead on; with read-ahead off the request still has one shape. */
static void t_serve_settings(void) {
    static const int conns[] = {4, 6, 8, 12, 14, 16};
    char id[16], path[64], err[128], want[32], *rep;
    size_t i;
    call(webui_smb_save, "{\"proto\":\"webdavs\",\"server\":\"https://nas/dav\",\"user\":\"t\",\"password\":\"pw\"}");
    CHECK(g_status == 200);
    id_of(g_body, id);
    snprintf(path, sizeof path, "smb://%s/PS5/PPSA01234.pkg", id);
    g_next_reply = "{\"session\":\"0123456789abcdef\",\"port\":12345,\"name\":\"PPSA01234.pkg\"}";
    for (i = 0; i < sizeof conns / sizeof conns[0]; i++) {
        webui_smb_set_read_ahead(1);
        webui_smb_set_webdav_conns(conns[i]);
        rep = webui_smb_serve_start(path, NULL, 0, err, sizeof err);
        CHECK(rep != NULL);
        free(rep);
        snprintf(want, sizeof want, "\"dav_conns\":%d", conns[i]);
        CHECK(strstr(g_req, "\"op\":\"serve\"") && strstr(g_req, "\"read_ahead\":true") && strstr(g_req, want));
    }
    webui_smb_set_read_ahead(0);
    webui_smb_set_webdav_conns(12);
    rep = webui_smb_serve_start(path, NULL, 0, err, sizeof err);
    CHECK(rep != NULL);
    free(rep);
    CHECK(!strstr(g_req, "read_ahead") && strstr(g_req, "\"dav_conns\":12"));
    g_next_reply = NULL;
    webui_smb_set_read_ahead(1);
    webui_smb_set_webdav_conns(WEBUI_SETTINGS_WEBDAV_CONNS_DEFAULT);
    snprintf(path, sizeof path, "{\"id\":\"%s\"}", id);
    call(webui_smb_remove, path);
}

/* Leases (leases.h): a NAS copy into a console folder another surface is deleting is refused with the
 * holder; a copy that starts is noted with its share and console keys; a share delete under a NAS
 * copy's read lease is refused. */
static void t_leases(void) {
    char id[16], body[512];
    lease_owner_t o;
    lease_req_t r;
    lease_hit_t hit;
    uint64_t lid = 0;
    leases_reset(100);
    call(webui_smb_save, "{\"server\":\"NAS\",\"share\":\"Games\",\"user\":\"\",\"password\":\"\"}");
    CHECK(g_status == 200);
    id_of(g_body, id);
    memset(&o, 0, sizeof o);
    snprintf(o.device, sizeof o.device, "console");
    snprintf(o.client, sizeof o.client, "q1");
    CHECK(lease_req_fill(&r, "path:/data/lease-test", LEASE_CHANGE, 0) == 0);
    CHECK(leases_take(&r, 1, &o, "Deleting lease-test", 90, 0, &lid, &hit, NULL, 0, NULL) == 1);
    snprintf(body, sizeof body, "{\"src\":\"smb://%s/PS5/x.pkg\",\"dest\":\"/data/lease-test/x.pkg\"}", id);
    call(webui_smb_copy, body);
    CHECK(g_status != 200 && strstr(g_body, "path_changing") && strstr(g_body, "This PS5"));
    CHECK(leases_release(lid, NULL) == 1);
    g_smb_notes = 0;
    call(webui_smb_copy, body);
    CHECK(g_status == 200 && g_smb_notes == 1);
    CHECK(!strcmp(g_note_read, "share:smb://NAS/Games/PS5/x.pkg") && !strcmp(g_note_write, "path:/data/lease-test/x.pkg"));
    /* the share path being read: a delete of its folder on the NAS is refused */
    CHECK(lease_req_fill(&r, g_note_read, LEASE_READ, 0) == 0);
    o.client[0] = 'z';
    CHECK(leases_take(&r, 1, &o, "Copying x.pkg", 90, 0, &lid, &hit, NULL, 0, NULL) == 1);
    snprintf(body, sizeof body, "{\"path\":\"smb://%s/ps5\"}", id); /* shares fold case */
    call(webui_smb_delete, body);
    CHECK(g_status != 200 && strstr(g_body, "path_reading"));
    CHECK(leases_release(lid, NULL) == 1);
    call(webui_smb_delete, body);
    CHECK(g_status == 200);
    /* an FTP server's key names its scheme and the folder it signs in to ("~"), as the daemon's
     * jobs do (smbd_jobs.c jobs_lease_key), so both sides lease the same thing */
    call(webui_smb_save, "{\"proto\":\"ftp\",\"server\":\"ftp://nas2\",\"user\":\"\",\"password\":\"\"}");
    CHECK(g_status == 200);
    id_of(g_body, id);
    g_smb_notes = 0;
    snprintf(body, sizeof body, "{\"src\":\"smb://%s/PS5/x.pkg\",\"dest\":\"/data/lease-test/x.pkg\"}", id);
    call(webui_smb_copy, body);
    CHECK(g_status == 200 && g_smb_notes == 1);
    CHECK(!strcmp(g_note_read, "share:ftp://nas2/~/PS5/x.pkg"));
    snprintf(body, sizeof body, "{\"id\":\"%s\"}", id);
    call(webui_smb_remove, body);
    CHECK(g_status == 200);
}

static void t_status(void) {
    CHECK(webui_smb_http_status("smb_auth") == 403);
    CHECK(webui_smb_http_status("smb_unreachable") == 502);
    CHECK(webui_smb_http_status("smb_no_share") == 404);
    CHECK(webui_smb_http_status("exists") == 409);
    CHECK(webui_smb_http_status("no_space") == 507);
    CHECK(webui_smb_http_status("smb_loader_unavailable") == 503);
    CHECK(webui_smb_http_status("bad_host") == 400);
    CHECK(webui_smb_http_status("weird") == 500);
}

static void t_lines(void) {
    smb_share_t a, b;
    uint8_t key[32], other[32];
    char line[4096];
    int k;
    memset(&a, 0, sizeof a);
    memset(key, 7, sizeof key);
    memset(other, 8, sizeof other);
    strcpy(a.id, "0a1b2c3d");
    strcpy(a.host, "nas");
    strcpy(a.share, "共享");
    strcpy(a.user, "bob");
    strcpy(a.password, "p\"w\\d");
    strcpy(a.start_path, "a/b");
    CHECK(smb_share_check(&a, NULL) == 0 && a.port == 445 && strcmp(a.name, "nas/共享") == 0);
    k = smb_share_to_line(&a, key, line, sizeof line);
    CHECK(k > 0 && !strstr(line, "p\\\"w"));
    CHECK(smb_share_from_line(line, (size_t)k, key, &b) == 0 && strcmp(b.password, "p\"w\\d") == 0 && b.has_password);
    CHECK(strcmp(b.share, "共享") == 0 && strcmp(b.start_path, "a/b") == 0);
    /* the wrong key: the share stays, its password does not */
    CHECK(smb_share_from_line(line, (size_t)k, other, &b) == 0 && !b.has_password && b.password[0] == '\0');
    CHECK(smb_share_from_line("{\"id\":\"zz\"}", 11, key, &b) != 0);
    CHECK(smb_share_to_line(&a, key, line, 20) == -1);
    {
        char id[16], rel[256];
        CHECK(smb_path_parse("smb://0a1b2c3d/x/y/", id, rel, sizeof rel) == 0 && !strcmp(id, "0a1b2c3d") && !strcmp(rel, "x/y"));
        CHECK(smb_path_parse("smb://0a1b2c3d", id, rel, sizeof rel) == 0 && rel[0] == '\0');
        CHECK(smb_path_parse("smb://0A1B2C3D/x", id, rel, sizeof rel) != 0);
        CHECK(smb_path_parse("smb://0a1b2c3/x", id, rel, sizeof rel) != 0);
        CHECK(smb_path_parse("smb://0a1b2c3d/../x", id, rel, sizeof rel) != 0);
        CHECK(smb_path_parse("/data/x", id, rel, sizeof rel) != 0);
        CHECK(smb_path_make("0a1b2c3d", "x", rel, sizeof rel) == 0 && !strcmp(rel, "smb://0a1b2c3d/x"));
    }
}

/* A job's status is the job's outcome: a failed or cancelled job's "error" is relayed as 200 with
 * the status, never turned into the request's own failure (507 / 409 / 502, which the page read as
 * the daemon gone). Only a daemon refusal (no "state") maps to a status. */
static void t_job_status(void) {
    static const char failed[] =
        "{\"job\":\"0123456789abcdef0123456789abcdef\",\"kind\":\"download\",\"state\":\"failed\",\"bytes_done\":5,"
        "\"bytes_total\":9,\"files_done\":0,\"files_total\":1,\"scanning\":false,\"reconnects\":0,\"dialect\":785,"
        "\"started\":1,\"current\":\"a.pkg\",\"src\":\"a.pkg\",\"dest\":\"/data/a.pkg\",\"error\":\"no_space\","
        "\"failed\":\"a.pkg\",\"detail\":\"\"}";
    static const char cancelled[] =
        "{\"job\":\"0123456789abcdef0123456789abcdef\",\"kind\":\"upload\",\"state\":\"cancelled\",\"error\":\"cancelled\"}";
    static const char running[] =
        "{\"job\":\"0123456789abcdef0123456789abcdef\",\"kind\":\"scan\",\"state\":\"running\",\"error\":null}";
    const char *q = "{\"job\":\"0123456789abcdef0123456789abcdef\"}";
    g_next_reply = failed;
    call(webui_smb_job, q);
    CHECK(g_status == 200 && strcmp(g_body, failed) == 0);
    g_next_reply = cancelled;
    call(webui_smb_job, q);
    CHECK(g_status == 200 && strcmp(g_body, cancelled) == 0);
    g_next_reply = running;
    call(webui_smb_job, q);
    CHECK(g_status == 200 && strcmp(g_body, running) == 0);
    /* the daemon's own refusals */
    g_next_reply = "{\"error\":\"not_found\"}";
    call(webui_smb_job, q);
    CHECK(g_status == 404 && strstr(g_body, "unknown_job"));
    g_next_reply = "{\"error\":\"busy\"}";
    call(webui_smb_job, q);
    CHECK(g_status == 503 && strstr(g_body, "busy"));
    g_next_reply = NULL;
    call(webui_smb_job, "{\"job\":\"nope\"}");
    CHECK(g_status == 400 && strstr(g_body, "bad_job"));
}

/* The per-console key is replaced only when there is none: a key file that cannot be read is an
 * error, not a new key (which would leave every saved password undecryptable). */
static void t_key_file(void) {
    char before[80], after[80];
    FILE *f;
    size_t n;
    call(webui_smb_save, "{\"server\":\"nas\",\"share\":\"k\",\"user\":\"u\",\"password\":\"p\"}");
    CHECK(g_status == 200);
    f = fopen(g_key, "rb");
    n = f ? fread(before, 1, sizeof before - 1, f) : 0;
    if (f) fclose(f);
    before[n] = '\0';
    CHECK(n == 64);
    if (geteuid() != 0) { /* root reads a 000 file; the check needs the refusal */
        CHECK(chmod(g_key, 0) == 0);
        call(webui_smb_shares, "{}");
        CHECK(g_status == 500 && strstr(g_body, "io_error"));
        CHECK(chmod(g_key, 0600) == 0);
        f = fopen(g_key, "rb");
        n = f ? fread(after, 1, sizeof after - 1, f) : 0;
        if (f) fclose(f);
        after[n] = '\0';
        CHECK(n == 64 && strcmp(before, after) == 0);
        call(webui_smb_shares, "{}");
        CHECK(g_status == 200 && strstr(g_body, "\"has_password\":true"));
    }
    /* an empty (never finished) key file is made again */
    unlink(g_file);
    f = fopen(g_key, "wb");
    if (f) fclose(f);
    call(webui_smb_shares, "{}");
    CHECK(g_status == 200);
    f = fopen(g_key, "rb");
    n = f ? fread(after, 1, sizeof after - 1, f) : 0;
    if (f) fclose(f);
    after[n] = '\0';
    CHECK(n == 64 && strcmp(before, after) != 0);
}

/* A shares file that cannot be read to its end is an error, never "the shares read so far": with
 * those taken for all of them, the next save wrote the file back without the rest. A folder in the
 * file's place opens and then fails every read. */
static void t_read_error(void) {
    smb_share_t *v = calloc(SMB_SHARES_MAX, sizeof *v);
    if (!v) abort();
    unlink(g_file);
    CHECK(mkdir(g_file, 0700) == 0);
    CHECK(smb_shares_load(v, SMB_SHARES_MAX) == SMB_SHARES_E_IO);
    call(webui_smb_shares, "{}");
    CHECK(g_status == 500 && strstr(g_body, "io_error"));
    CHECK(rmdir(g_file) == 0);
    CHECK(smb_shares_load(v, SMB_SHARES_MAX) == 0);
    free(v);
}

int main(void) {
    snprintf(g_dir, sizeof g_dir, "/tmp/ps5upload-webui-smb-%d", (int)getpid());
    snprintf(g_file, sizeof g_file, "%s/shares.jsonl", g_dir);
    snprintf(g_key, sizeof g_key, "%s/shares.key", g_dir);
    mkdir(g_dir, 0700);
    smb_shares_set_paths(g_file, g_key);
    g_cfg.may_write = allow_write;
    g_cfg.may_read = allow_read;
    t_lines();
    t_save_list_remove();
    t_sources();
    t_sftp();
    t_pc_and_library();
    t_paths_and_copy();
    t_serve_settings();
    t_leases();
    t_status();
    t_job_status();
    t_key_file();
    t_read_error();
    unlink(g_file);
    unlink(g_key);
    {
        char sp[400];
        snprintf(sp, sizeof sp, "%s/sources.jsonl", g_dir);
        unlink(sp);
    }
    rmdir(g_dir);
    if (g_fail) {
        fprintf(stderr, "%d check(s) failed\n", g_fail);
        return 1;
    }
    printf("webui smb self-test: ok\n");
    return 0;
}
