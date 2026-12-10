/* The name a fake package gives its game, read and changed in the package file itself, on the
 * console (#1140): the C twin of the engine's ps5upload_fpkg::pkg_name (#937, #1024), which the
 * app's Upload & Install › Name on the PS5 uses on a computer. The Minion page's install dialogs
 * call it through /api/pkg/name and /api/pkg/rename (webui_pkg.c).
 *
 * The rules are the engine's, ported line for line:
 *   - only a fake (debug-signed) package is changed: an official one is refused ("retail"), a
 *     delta update ("patch", its name is the game's) and a package without a name ("no_name") too;
 *   - a PS4 package (#1170): only one that opens with the usual all-zero passcode; its names are in
 *     param.sfo (entry 0x1000), where each string has a fixed room, its digests are SHA-256 and its
 *     header signature the one fake-package tools write. The rest of this list is PS5's;
 *   - the container's param.json (entry 0x2000) gets the name, at the same length: a shorter one is
 *     padded with spaces before its closing brace, a longer one gives up whitespace between its
 *     tokens; nothing in the package moves and the file keeps its length. A name that does not fit
 *     is refused;
 *   - every digest over it is recomputed (SHA3-256: the digest table's slots, the general digests'
 *     param slot, the header rollups at 0x100/0x120, the digest table's digest, the body digest,
 *     the package digest, and the header "signature" at 0x1000, an RSA encryption of SHA3(header)
 *     under a public modulus), after checking that each of them holds in the package as it is (a
 *     package whose digests follow another rule is refused, not guessed at);
 *   - outside the container, in the ZIP that ends the package: playgo-chunk.crc (a CRC-32C per
 *     64 KiB block) for the blocks the change touches, pfsimage.xml's digests and name, and the
 *     ZIP's own CRC-32 of each.
 *
 * Writing is safe: the bytes about to be overwritten go to an undo journal beside the package
 * first (on disk before the package is touched), the result is read back from disk and checked,
 * and anything short of that puts the package back as it was. A journal a crash left is settled
 * (the package put back) the next time the package is read or renamed here.
 *
 * Plain C over a file descriptor (pread/pwrite): the host self-test runs it against real packages.
 * Every read is bounded; nothing large is held in memory (the container's body is hashed in
 * 64 KiB reads). */
#ifndef PS5UPLOAD_PKG_NAME_H
#define PS5UPLOAD_PKG_NAME_H

#include <stddef.h>
#include <stdint.h>

/* The longest name accepted, in UTF-8 bytes (what Sony's tools allow a titleName). */
#define PKG_NAME_MAX_BYTES 127u
/* The most names (languages) a package may hold here; a PS5 package has at most ~30. */
#define PKG_NAME_MAX_ENTRIES 64
#define PKG_NAME_KEY_CAP 32
/* A name as a package holds it may be longer than a new one may be. */
#define PKG_NAME_TEXT_CAP 512

typedef struct {
    char key[PKG_NAME_KEY_CAP];   /* "en-US"; "" for the name outside any language */
    char name[PKG_NAME_TEXT_CAP];
} pkg_name_entry_t;

typedef struct {
    char key[PKG_NAME_KEY_CAP];
    size_t used; /* stored bytes the name takes now */
    size_t max;  /* the most it may take on its own */
} pkg_name_lang_room_t;

/* A package's names as it holds them. */
typedef struct {
    char platform[4];       /* "ps5" or "ps4" */
    char content_id[40];
    char name[PKG_NAME_TEXT_CAP]; /* the default language's name ("" when none) */
    int default_index;      /* into entries, -1 when there is no name */
    int count;
    pkg_name_entry_t entries[PKG_NAME_MAX_ENTRIES];
    int other_names;        /* entries holding another name than `name` */
    /* Why the names can't be changed (NULL when they can): "retail", "patch", "no_name" or
     * "unsupported", with the reason in English. */
    const char *refusal;
    char reason[320];
    /* How long a new name may be (has_room only when it can be changed), in UTF-8 bytes. */
    int has_room;
    size_t room_default;    /* changing the entries that hold the default name */
    size_t room_all;        /* giving every language the name */
    size_t room_shared;     /* all names together, one by one (stored bytes) */
    pkg_name_lang_room_t lang[PKG_NAME_MAX_ENTRIES];
} pkg_names_t;

/* What to change: one name (for the entries that hold the default name, or every entry with
 * all_languages), or each named language its own (keys as pkg_names_t lists them). */
typedef struct {
    const char *name;       /* NULL: by language */
    int all_languages;
    int n;                  /* by language: keys[i] gets names[i] */
    const char *const *keys;
    const char *const *names;
} pkg_name_change_t;

typedef struct {
    uint64_t offset;
    uint32_t len;
    uint8_t *data;
} pkg_name_patch_t;

/* A change, planned: nothing written yet. */
typedef struct {
    char platform[4];       /* "ps5" or "ps4" */
    char previous[PKG_NAME_TEXT_CAP];
    char name[PKG_NAME_TEXT_CAP];
    int changed;            /* name entries that change (0: it already has these names) */
    int npatches;
    pkg_name_patch_t *patches; /* in offset order, never overlapping, inside the file */
    uint64_t len;           /* the package's length, which the change keeps */
    int count;
    pkg_name_entry_t *expect; /* the entries as they read afterwards (count of them) */
    int reader_reads_name;  /* the package preview read the previous name, so must read the new */
    int ncrc;
    uint64_t *crc_blocks;   /* the 64 KiB blocks whose playgo-chunk.crc entry changes */
    int nzip;
    char zip_members[2][160]; /* ZIP members whose own CRC-32 changes */
} pkg_name_plan_t;

/* A package read through a reader, not a file here: one on a network share, read by the SMB daemon
 * (#1140). read gets `len` bytes at `off` into buf (0), or fails (-1); it is never asked past `len`,
 * the package's length. */
typedef struct {
    int (*read)(void *ctx, uint64_t off, void *buf, size_t len);
    void *ctx;
    uint64_t len;
} pkg_name_src_t;

/* Error classes: -1 not a package or unreadable (err says), -2 refused (a rule: err says why). */
#define PKG_NAME_ERR_READ (-1)
#define PKG_NAME_ERR_REFUSED (-2)

/* The names of the package open on fd. 0 (out filled, perhaps with a refusal), or an error class
 * with the reason in err. `out` is large (~45 KiB): put it on the heap. */
int pkg_name_read(int fd, pkg_names_t *out, char *err, size_t cap);

/* Plans `chg` on the package open on fd. 0 (plan filled; free it with pkg_name_plan_free), or an
 * error class with the reason in err. A plan without patches: it already has these names. */
int pkg_name_plan(int fd, const pkg_name_change_t *chg, pkg_name_plan_t *plan, char *err, size_t cap);

/* Reads the package back after the plan's patches were written: 0, or -2 with what is wrong. */
int pkg_name_check(int fd, const pkg_name_plan_t *plan, char *err, size_t cap);

void pkg_name_plan_free(pkg_name_plan_t *plan);

/* The same three over a reader (the fd ones read the file through one). */
int pkg_name_read_src(const pkg_name_src_t *src, pkg_names_t *out, char *err, size_t cap);
int pkg_name_plan_src(const pkg_name_src_t *src, const pkg_name_change_t *chg, pkg_name_plan_t *plan, char *err,
                      size_t cap);
int pkg_name_check_src(const pkg_name_src_t *src, const pkg_name_plan_t *plan, char *err, size_t cap);

/* A rename of a package nobody can write (on a share), made in what is read instead (#1140): plans
 * `chg`, then reads the package back through the plan's patches and checks it as pkg_name_apply
 * checks a file it wrote. 0 (plan filled: serve the package with pkg_name_overlay over every read;
 * the bytes are those pkg_name_apply would have written), or an error class with nothing to free. */
int pkg_name_plan_stream(const pkg_name_src_t *src, const pkg_name_change_t *chg, pkg_name_plan_t *plan, char *err,
                         size_t cap);

/* Lays the plan's patches over buf, which holds the package's bytes [off, off+len) as they are. */
void pkg_name_overlay(const pkg_name_plan_t *plan, uint64_t off, void *buf, size_t len);

/* `name` as it is stored: trimmed, not empty, valid UTF-8, no control characters, at most
 * PKG_NAME_MAX_BYTES. 0 (out holds it), or -2 with the reason. *code (may be NULL) gets
 * "name_empty", "name_control" or "name_too_long". */
int pkg_name_clean(const char *name, char *out, size_t out_cap, const char **code, char *err, size_t cap);

/* Where the undo journal of `path` is kept: ".<file name>.name-undo" in the same folder. */
int pkg_name_journal_path(const char *path, char *out, size_t cap);

/* Puts back a package a rename was interrupted in (its journal is there): 0 nothing to do or put
 * back (*restored 1 when it was), -1 with the reason when the journal could not be applied. */
int pkg_name_settle(const char *path, int *restored, char *err, size_t cap);

/* Renames the package at `path` in place: settle, plan, journal, write, read back and check,
 * and on any failure put back as it was. 0 (plan filled; free it), or an error class.
 * `warning` (may be NULL) gets a note when the change is in and checked but the journal's removal
 * could not be confirmed. */
int pkg_name_apply(const char *path, const pkg_name_change_t *chg, pkg_name_plan_t *plan, char *warning,
                   size_t wcap, char *err, size_t cap);

/* The JSON the page reads: /api/pkg/name's {platform, content_id, name, default_language, entries,
 * other_names, refusal, max_bytes, room} and /api/pkg/rename's {platform, previous, name, changed,
 * entries, written_bytes[, warning]}. The length, or -1 when it does not fit. */
int pkg_name_names_json(const pkg_names_t *n, char *out, size_t cap);
int pkg_name_plan_json(const pkg_name_plan_t *p, const char *warning, char *out, size_t cap);

/* SHA3-256, CRC-32C, CRC-32 and the PKCS#1 v1.5 encryption under the metadata modulus (65537), as
 * the package uses them (exposed for the self-test's reference vectors). */
void pkg_name_sha3(const void *data, size_t n, uint8_t out[32]);
void pkg_name_sha256(const void *data, size_t n, uint8_t out[32]);
uint32_t pkg_name_crc32c(uint32_t crc, const void *data, size_t n);
uint32_t pkg_name_crc32(uint32_t crc, const void *data, size_t n);
void pkg_name_rsa_metadata(const uint8_t *msg, size_t n, uint8_t out[384]);

#endif
