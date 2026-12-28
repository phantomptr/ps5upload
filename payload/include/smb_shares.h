/* Network servers saved on the console for its own Files page (the network sources daemon,
 * smbd_proto.h, does the network side): SMB shares, FTP / FTPS and WebDAV (http / https) servers.
 *
 * Two files with one line format: SMB shares in SMB_SHARES_PATH, every other protocol in
 * SMB_SOURCES_PATH (with "proto"). An older helper only ever reads and rewrites the first, so after a
 * downgrade it can neither drop the others nor take an FTP server for an SMB share. Ids are unique
 * across both; each file keeps at most SMB_SHARES_PER_FILE.
 *
 * File: SMB_SHARES_PATH, one JSON object per line:
 *   {"id":"3fa2c1d0","name":"NAS","host":"192.168.1.10","port":445,"share":"Media","user":"bob",
 *    "domain":"","start_path":"Games","secret":"<hex>"}
 * SMB_SOURCES_PATH lines add "proto" ("ftp", "ftps", "webdav", "webdavs", "sftp"), "base" (WebDAV: the DAV
 * root, paths are under it), "from_root" (FTP: paths from the server's "/") and "host_key" (FTPS and
 * WebDAV over https: the accepted certificate fingerprint; SFTP: the accepted host key's, both
 * "SHA256:<base64>"; not a secret); "share" and "domain" are "". An SFTP server signed in to with a key
 * adds "key_secret": the private key's text sealed exactly like the password.
 * WebDAV and WebDAVS lines may also add "user_agent": a custom HTTP User-Agent, trimmed
 * printable ASCII, at most 256 bytes. Missing or empty means the default "ps5upload";
 * it is never emitted for, nor kept on, another protocol. Old lines without it load
 * unchanged.
 * The field names follow the desktop app's saved connections (engine remote/store.rs Connection:
 * id, name, host, port, share, user, start_path), plus "domain"; a later import between the two can
 * map them one to one.
 *
 * The password never sits in the file as text: "secret" is XChaCha20-Poly1305 (Monocypher) of it
 * under a per-console key in SMB_SHARES_KEY_PATH (32 random bytes, 0600), nonce || mac || text in
 * hex. That keeps it out of anything that copies the file (a bug report, a backup, a log); it is not
 * a defence against someone who can read both files. Nothing here logs a password, and the web API
 * only ever reports has_password.
 *
 * Paths on a share, as the page names them: "smb://<id>/<path in the share>". */
#ifndef PS5UPLOAD_SMB_SHARES_H
#define PS5UPLOAD_SMB_SHARES_H

#include <stddef.h>
#include <stdint.h>

#include "smbd_proto.h"
#include "smbd_user_agent.h"

#define SMB_SHARES_PATH SMBD_DIR "/shares.jsonl"
#define SMB_SOURCES_PATH SMBD_DIR "/sources.jsonl"
#define SMB_SHARES_KEY_PATH SMBD_DIR "/shares.key"
#define SMB_SHARES_PER_FILE 16
#define SMB_SHARES_MAX (2 * SMB_SHARES_PER_FILE) /* every saved server, both files */
#define SMB_PROTOS_JSON "[\"smb\",\"ftp\",\"ftps\",\"webdav\",\"webdavs\",\"sftp\"]" /* what this helper can save */
#define SMB_HOST_KEY_MAX 64u
#define SMB_KEY_MAX 8192u /* an SFTP private key's text (RFS_KEY_MAX in the daemon) */
#define SMB_ID_LEN 8
#define SMB_NAME_MAX 128u
#define SMB_FIELD_MAX 256u
#define SMB_PATH_PREFIX "smb://"

typedef struct {
    char id[SMB_ID_LEN + 1];
    char proto[8]; /* "smb" (also when empty), "ftp", "ftps", "webdav", "webdavs", "sftp" */
    char name[SMB_NAME_MAX];
    char host[SMB_FIELD_MAX];
    uint16_t port;
    char share[SMB_FIELD_MAX];
    char user[SMB_FIELD_MAX];
    char domain[SMB_FIELD_MAX];
    char start_path[1024];
    char base[1024];                  /* WebDAV */
    int from_root;                    /* FTP */
    char host_key[SMB_HOST_KEY_MAX];  /* FTPS, WebDAV over https: the certificate; SFTP: the host key */
    char user_agent[SMBD_USER_AGENT_MAX + 1]; /* WebDAV(S) only: custom header value; "" = ps5upload */
    char password[SMB_FIELD_MAX];
    int has_password;
    char ssh_key[SMB_KEY_MAX];        /* SFTP: a private key's text (stored encrypted, "key_secret") */
    int has_key;
} smb_share_t; /* ~12 KiB: keep arrays of them on the heap */

/* 1 for an SMB share (proto "smb" or empty). */
int smb_share_is_smb(const smb_share_t *s);
/* The protocol's usual port: 445, 21 (FTP and FTPS: 990 means implicit TLS), 80, 443; 0 = unknown. */
unsigned smb_proto_port(const char *proto);

enum {
    SMB_SHARES_OK = 0,
    SMB_SHARES_E_IO = -1,
    SMB_SHARES_E_FULL = -2,
    SMB_SHARES_E_NOT_FOUND = -3,
    SMB_SHARES_E_BAD = -4,
};

/* ---- pure (host-tested) ---- */

/* One saved share as its file line (no newline). `key` encrypts the password; with an empty
 * password no "secret" is written. Returns the length, or -1 when it does not fit `cap`. */
int smb_share_to_line(const smb_share_t *s, const uint8_t key[32], char *out, size_t cap);
/* A file line back into `s` (password decrypted). 0, or -1 for a line that is not one (a bad secret
 * drops only the password: has_password 0). */
int smb_share_from_line(const char *line, size_t n, const uint8_t key[32], smb_share_t *s);

/* The fields a page sends are acceptable (proto, host, share, user/domain lengths, start_path and
 * base shape, host_key form, name). Fills in defaults: the protocol's port, a name from host/share
 * when empty; clears the fields another protocol has no use for. 0 or -1 (`why` names the field:
 * "bad_proto", "bad_host", "bad_share", "bad_name", "bad_user", "bad_domain", "bad_path",
 * "bad_base", "bad_host_key", "bad_user_agent"). The optional WebDAV user_agent is trimmed of
 * ASCII spaces, must then be at most 256 printable ASCII (0x20..0x7E) bytes, and is cleared
 * to mean the default "ps5upload"; other protocols always clear it. */
int smb_share_check(smb_share_t *s, const char **why);

/* An FTP or WebDAV server as typed: "nas", "nas:2121", "[fe80::1]:21", "ftps://nas/games",
 * "https://nas:5006/remote.php/dav/files/me". A scheme must name `proto` ("ftp", "ftps", "webdav":
 * http:// or dav://, "webdavs": https:// or davs://). Out: host, port (0 when not given) and the
 * path after the address, percent-decoded and normalized ("" for none). Credentials in the text are
 * refused. 0 or -1. Pure. */
int smb_parse_source_server(const char *in, const char *proto, char *host, size_t host_cap, uint16_t *port,
                            char *path, size_t path_cap);

/* "smb://<id>/<path>" -> id and the normalized share path (smbd_path.h rules). 0 or -1. */
int smb_path_parse(const char *p, char id[SMB_ID_LEN + 1], char *rel, size_t cap);
/* The page's name for a share path. 0 or -1 when it does not fit. */
int smb_path_make(const char *id, const char *rel, char *out, size_t cap);

/* ---- the file (serialized under one lock) ---- */

/* Every saved share (passwords decrypted), at most `max`. Returns the count, or a negative code. */
int smb_shares_load(smb_share_t *out, int max);
/* One by id: 0 or SMB_SHARES_E_NOT_FOUND / _E_IO. */
int smb_shares_get(const char *id, smb_share_t *out);
/* Add (s->id empty: a fresh id is chosen and written back) or replace (same id). */
int smb_shares_put(smb_share_t *s);
int smb_shares_remove(const char *id);

/* Test hook: another file and key file (NULL restores the defaults); the other protocols' file is
 * "sources.jsonl" beside `file`. */
void smb_shares_set_paths(const char *file, const char *key_file);

#endif
