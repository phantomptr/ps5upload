/* A package in parts on the PS5 (#1317), read as the one file it was: the C twin of the engine's
 * ps5upload_pkg::parse_split_pkg and declared_size_from, so the same sets are recognised here and
 * on the computer.
 *
 *   Game.pkg + Game.pkg.0, Game.pkg.1, ...
 *   Game_0.pkg + Game_1.pkg, Game_2.pkg, ...  (also _00, _01: a number is spelled with the first
 *                                              one's width or with 1 to 3 digits)
 *
 *   Game.pkg.001 + Game.pkg.002, ...          (counted from 1, or from 0: at least two digits, all
 *                                              as wide as the first one's)
 *
 * After the last _N.pkg can come Game_sc.pkg (#1391), which holds the package's container: it is the
 * last part when it starts as a container and the package's header puts the container right where
 * the numbered parts end.
 *
 * A later _N.pkg with a package header of its own is another package: it ends the set. The
 * layouts never mix, and parts are taken in order up to the first number that is not there.
 *
 * The parts are only ever read. Each is opened without following a link, and has to be as long
 * and as old as when the set was found: a part that changes in between is an error, never other
 * bytes. Shared by the helper (webui_pkg.c) and the daemon that serves Sony's installer
 * (smb/smbd_partsfs.c); plain POSIX, tested on the host (tests/pkg_parts_selftest.c). */
#ifndef PS5UPLOAD_PKG_PARTS_H
#define PS5UPLOAD_PKG_PARTS_H

#include <stddef.h>
#include <stdint.h>

#include "pkg_info.h"

#define PKG_PARTS_MAX 1024u
#define PKG_PARTS_PATH_MAX 1024u
#define PKG_PARTS_WHY_MAX 320u

typedef struct pkg_parts pkg_parts_t;

/* `path` is named as the first part of a set that is counted (Game.pkg.001, Game.pkg.000): a package
 * although it does not end in .pkg. */
int pkg_parts_counted_first(const char *path);

/* The set whose first part is `first` (an absolute path). A lone package is a set of one. NULL with
 * a token in *cause ("not_found", "not_a_file", "read_failed", "pkg_no_memory"). */
pkg_parts_t *pkg_parts_find(const char *first, const char **cause);
void pkg_parts_free(pkg_parts_t *p);

unsigned pkg_parts_count(const pkg_parts_t *p);
uint64_t pkg_parts_total(const pkg_parts_t *p);
/* Part `i`'s path. 0, or -1 when it does not fit or there is no such part. */
int pkg_parts_path(const pkg_parts_t *p, unsigned i, char *out, size_t cap);

/* Whether the set can be installed. 0, or -1 with `why` saying what is wrong and where:
 *   "pkg_part_missing: <name>"  the part that should come next (a number, or the _sc.pkg) is not there
 *   "pkg_part_size: <name>"     a part is shorter than the others (cut off, or still being copied)
 *   "pkg_part_foreign: <name>"  the part that should come next is a package of its own
 *   "read_failed"               the set could not be read
 * A lone package that is not named as a first part passes: nothing says it had more. */
int pkg_parts_check(pkg_parts_t *p, char *why, size_t cap);

/* Bytes read at `off` of the whole (fewer than n at the end of a part; 0 at the end of the set), or
 * PKG_PARTS_IO, or PKG_PARTS_CHANGED when a part is gone or no longer the file that was found. One
 * thread at a time. */
#define PKG_PARTS_IO (-1)
#define PKG_PARTS_CHANGED (-2)
long long pkg_parts_pread(pkg_parts_t *p, void *buf, size_t n, uint64_t off);
/* The same as a pkg_read_fn (ctx is the set): exactly `len` bytes, 0 or -1. */
int pkg_parts_read(void *ctx, uint64_t off, void *buf, size_t len);

/* How long the package says it is (at least), from its own header, 0 when it does not say:
 * ps5upload_pkg::declared_size_from. `size` is what can be read. */
uint64_t pkg_declared_size(pkg_read_fn rd, void *ctx, uint64_t size);

#endif
