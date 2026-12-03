/* Pure FTP text rules for ftpfs.c (no I/O; host-tested and fuzzed in payload/tests/ftp_parse_selftest.c):
 * reply lines, passive-mode replies, FEAT, PWD, MLSD facts and LIST lines in the Unix `ls -l` and
 * Windows (IIS) DIR forms. Everything here reads untrusted server text: lengths are bounded by the
 * caller's buffers, nothing is allocated, and a line that is not understood is skipped, never
 * guessed at. The listing rules follow the desktop app's (engine remote/ftp_fs.rs), with its test
 * lines. */
#ifndef PS5UPLOAD_FTP_PARSE_H
#define PS5UPLOAD_FTP_PARSE_H

#include <stddef.h>
#include <stdint.h>

/* A reply line: "NNN text" (the reply's last line) or "NNN-text" (more follow). 1 with *code and
 * *last set, 0 for a line inside a multi-line reply that does not start with a code. */
int ftp_reply_line(const char *line, int *code, int *last);

/* "227 Entering Passive Mode (h1,h2,h3,h4,p1,p2)" -> "h1.h2.h3.h4" and the port. 0 or -1. */
int ftp_parse_pasv(const char *text, char *host, size_t cap, uint16_t *port);
/* "229 Entering Extended Passive Mode (|||port|)" (any delimiter) -> the port. 0 or -1. */
int ftp_parse_epsv(const char *text, uint16_t *port);
/* The quoted path of a "257" reply ("" quotes inside are one quote). 0 or -1. */
int ftp_parse_pwd(const char *text, char *out, size_t cap);

enum {
    FTP_FEAT_MLST = 1u << 0,
    FTP_FEAT_UTF8 = 1u << 1,
    FTP_FEAT_EPSV = 1u << 2,
    FTP_FEAT_REST = 1u << 3, /* "REST STREAM" */
    FTP_FEAT_SIZE = 1u << 4,
    FTP_FEAT_MDTM = 1u << 5,
};
/* One line of a FEAT reply's body (" MLST type*;size*;modify*;") -> its flag, or 0. */
unsigned ftp_feat_line(const char *line);

/* "YYYYMMDDHHMMSS[.fff]" (UTC, MLSD modify / MDTM) -> Unix seconds. 0 or -1. */
int ftp_parse_time14(const char *s, size_t n, int64_t *out);

typedef enum { FTP_E_FILE = 1, FTP_E_DIR = 2, FTP_E_LINK = 3 } ftp_ekind_t;

typedef struct {
    const char *name; /* into the line; not NUL-terminated */
    size_t name_len;
    ftp_ekind_t kind;
    uint64_t size;    /* 0 for a folder; a link's own size from LIST */
    int64_t mtime;    /* Unix seconds, 0 when the line's date cannot be read */
} ftp_entry_t;

/* One listing line (no line ending). mlsd: an MLSD line, else a LIST line (`ls -l` or DOS). `now`
 * is the time a `ls -l` date without a year is read against (it names a date within the last
 * year). 1 = an entry, 0 = not one (".", "..", "total N", a line that is not understood). */
int ftp_list_line(const char *line, size_t len, int mlsd, int64_t now, ftp_entry_t *e);

/* `rel` (a path under the top: "" or "a/b") as a path on the server, under `home` ("/" or the
 * folder signed in to): "/home/t" + "a/b" -> "/home/t/a/b". 0, or -1 when it does not fit. */
int ftp_path_under(const char *home, const char *rel, char *out, size_t cap);

#endif
