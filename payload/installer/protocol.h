#ifndef PS5UPLOAD_INSTALLER_PROTOCOL_H
#define PS5UPLOAD_INSTALLER_PROTOCOL_H

#include <stddef.h>
#include <stdint.h>

#define INST_REQ_MAX   8192
#define INST_URL_MAX   2048
#define INST_PATH_MAX  1024
#define INST_HINT_MAX  256
#define INST_JOBID_MAX 64

typedef enum {
    INST_OP_UNKNOWN = 0,
    INST_OP_HELLO,
    INST_OP_INSTALL,
    INST_OP_JOB,
    INST_OP_STOP,
} inst_op_t;

typedef enum {
    INST_SRC_NONE = 0,
    INST_SRC_URL,
    INST_SRC_PATH,
} inst_src_t;

typedef struct {
    inst_op_t  op;
    inst_src_t src;
    char       url[INST_URL_MAX];
    char       path[INST_PATH_MAX];
    char       name_hint[INST_HINT_MAX];
    /* The Downloads list's title and cover (1.6.4). Optional: name_hint stays the kind-only
     * name ("PPSA01234 (Base)") older daemons read, and the one fallen back to, with no cover,
     * when Sony refuses these as a bad parameter. */
    char       card_name[INST_HINT_MAX];
    char       icon_url[INST_HINT_MAX];
    char       job[INST_JOBID_MAX];
    /* An install with `"route":"path"`: hand Sony the file's plain path and
     * never serve it over loopback. Only the engine's guarded last resort
     * asks for it (a base game that is not installed, on a console that
     * refused its own loopback copy and cannot reach the engine). */
    int        bare_path;
    /* How long the engine waits for this install's answer, in seconds (`"wait_s"`, 1.6.5). Sony's
     * call for a large PS5 package can run past 15 minutes before it answers (#1098: 13 minutes
     * for 65 GB on FW 13.60), so the daemon's watchdog gives the call this long (plus a minute)
     * before it counts as never returning. 0: absent, the fixed ceiling. */
    uint32_t   wait_s;
    /* A stop with `"force":true`: also ends a job Sony is still being served. */
    int        force;
    /* NULL on success; otherwise our string error code ("bad_request"). */
    const char *error;
    /* The error is that the line was not one JSON object: for the daemon's log, which is told
     * (never the line's text). Not part of any answer. */
    int        not_object;
} inst_request_t;

/* Parse one JSON-lines request. Never reads past `len`; a request longer
 * than INST_REQ_MAX, malformed JSON, an unknown/absent op, or an install
 * that does not carry exactly one of url/path sets req->error="bad_request".
 * So does a line that is not one JSON object from its first byte to its last
 * (blanks around it apart): the port has no key, and another protocol's line
 * (an HTTP request whose path carries the keys) must never be a request. Only
 * the object's own members are read, never those of something nested in it.
 * Always fully initializes *req. */
void inst_parse_request(const char *buf, size_t len, inst_request_t *req);

int inst_icon_url_ok(const char *u);

/* SCE_APP_INSTALLER_ERROR_PARAM: Sony's refusal of a parameter it will not take. */
#define INST_SONY_ERROR_PARAM 0x80A30003u

/* The content name for the first call: the title when one came, else name_hint. */
const char *inst_card_name(const inst_request_t *req);

/* 1 when a refusal with `code` should be tried once more with name_hint and no cover: Sony
 * refused the call as a bad parameter and a title or a cover was in it. A content name of 128
 * bytes or more is refused that way (127 accepted; FW 13.60), so the card must never cost an
 * install. */
int inst_card_retry_plain(uint32_t code, const inst_request_t *req);

/* Reply builders. Each writes a single JSON object (no trailing newline;
 * the accept loop appends "\n"). Return bytes written excluding the NUL,
 * or -1 if `cap` is too small. */
int inst_reply_hello(char *out, size_t cap, const char *version,
                     const char *fw, const char *state,
                     uint32_t init_rc, int escalated);
int inst_reply_install_ok(char *out, size_t cap, const char *job,
                          const char *via);
int inst_reply_job(char *out, size_t cap, const char *phase,
                   uint64_t bytes_served, uint64_t total, uint32_t code);
int inst_reply_ok(char *out, size_t cap);
int inst_reply_err_busy(char *out, size_t cap, const char *job);
int inst_reply_err_not_ready(char *out, size_t cap, uint32_t init_rc);
int inst_reply_err_str(char *out, size_t cap, const char *error);
int inst_reply_err_sony(char *out, size_t cap, uint32_t code, const char *hint);

/* Pure boot-wait decision: 1 = perform the 25s wait, 0 = skip. Skips when
 * system uptime is already over 120 seconds. */
int inst_should_boot_wait(double uptime_seconds);

#endif /* PS5UPLOAD_INSTALLER_PROTOCOL_H */
