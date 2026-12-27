/* Shared by the app_dump_*.c files only (see app_dump.h). */
#ifndef PS5UPLOAD_APP_DUMP_INT_H
#define PS5UPLOAD_APP_DUMP_INT_H

#include <stddef.h>
#include <stdint.h>
#include <sys/types.h>

#include "app_dump.h"

/* The copy buffer: one per dump (one dump runs at a time), on the heap. */
#define AD_BUF_SIZE (8u * 1024u * 1024u)
uint8_t *ad_buf(void);
void ad_buf_release(void);

int ad_cancelled(const app_dump_hooks_t *h);
void ad_add(const app_dump_hooks_t *h, uint64_t files, uint64_t bytes);
/* mkdir -p. 0 or -1. */
int ad_mkdirs(const char *path);
/* The parent folder of `file`, made. 0 or -1. */
int ad_mkparent(const char *file);
int ad_write_all(int fd, const void *buf, size_t n);
int ad_pwrite_all(int fd, const void *buf, size_t n, off_t off);
/* 0 when all n bytes were read, -1 otherwise. */
int ad_pread_all(int fd, void *buf, size_t n, off_t off);
/* 1 when the data of the mounted file `path` is not on this console (see app_dump.h, "missing"). A
 * pointer so that the host test can say which files are missing. */
extern int (*app_dump_absent)(const char *path, uint64_t size);
/* pread(2), swapped by the host test. */
extern ssize_t (*ad_pread)(int fd, void *buf, size_t n, off_t off);
/* `size` bytes of in_fd from `off` into a new `dst` (truncated). track: progress via h->add (bytes
 * only; the caller adds the file). 0, -1 an error (errno), -2 cancelled. */
int ad_copy_range(int in_fd, uint64_t off, uint64_t size, const char *dst, const app_dump_hooks_t *h, int track);
/* A name from a package or an image is a plain relative path with no `..`, `.` or empty part. */
int ad_safe_relpath(const char *name);
/* param.sfo at `path`: a CATEGORY of exactly `from` becomes `to` (same length), in place, found
 * through the PSF key table. 1 rewritten, 0 no such CATEGORY (or another value), -1 unreadable or
 * malformed. */
int ad_sfo_swap_category(const char *path, const char *from, const char *to);

/* 1 for a name that may be a SELF, by its extension: what decrypting looks at. */
int ad_is_self_name(const char *name);

/* ---- a dump that goes on (app_dump_journal.c: what counts as whole) ----
 * One journal is open at a time: the one of the folder being written. */
#define AD_JOURNAL ".ps5u-dump-journal" /* left out of packages by name (ps5upload-fpkg, is_junk) */
#define AD_JOURNAL_NEW AD_JOURNAL ".ps5u-part" /* the next one, until it takes the place of the last */

/* What the dump came to before the folder the journal is in: for an add-on's folder, the title and the
 * add-ons finished before it. Those folders are finished and are not touched again. */
typedef struct {
    uint64_t files, bytes, decrypted, decrypt_failed;
    uint64_t late, late_bytes; /* files whose missing data was met only in the copy */
    int skipped;               /* decryption was skipped */
    unsigned ndone;
    char done[APP_DUMP_MAX_DLC][96];
    uint64_t done_fp[APP_DUMP_MAX_DLC];
} ad_base_t;

#define AD_HASH_START 0xcbf29ce484222325ull
uint64_t ad_hash(uint64_t h, const void *data, size_t n);

/* 1 when `dir` holds the journal of this very dump: `job` stands for the title, its version, the
 * options and the title's files with their sizes and dates, `sec` for the files that go in `dir`. */
int ad_jn_is(const char *dir, uint64_t job, uint64_t sec, ad_base_t *base);
/* Opens the journal of `dir`, new or (go_on) with what it says has arrived; *files and *bytes are what of
 * that is there. A journal that cannot be written is no error: the dump just cannot go on later. */
void ad_jn_open(const char *dir, uint64_t job, uint64_t sec, const ad_base_t *base, int go_on, int decrypt,
                uint64_t *files, uint64_t *bytes);
/* 1 while the files of a PS4 update are copied over the game's (else 0). */
void ad_jn_section(int sec);
/* What arrived since the last time is written to the drive and then down in the journal. -1 (errno) when
 * the drive says that it did not take the data. */
int ad_jn_flush(void);
/* The same, and the journal is closed (it stays on the drive). */
int ad_jn_close(void);

enum {
    AD_HAVE_NOT = 0, /* to be copied */
    AD_HAVE,         /* there and whole */
    AD_HAVE_COUNTED, /* the same, and in the numbers of ad_jn_open */
};
/* Whether `dst` is there and whole, from an earlier try: the `size` bytes of in_fd at `off`. */
int ad_have(const char *dst, int in_fd, uint64_t off, uint64_t size);
/* `dst` was copied. -1 as ad_jn_flush. */
int ad_arrived(const char *dst, int in_fd, uint64_t off, uint64_t size);

/* For the host test. */
extern uint64_t ad_jn_small, ad_jn_batch_bytes;
extern int (*ad_fsync)(int fd);
extern void (*ad_sync)(void);

/* ELF64 headers, spelled out so the host build needs no <elf.h>. */
typedef struct {
    unsigned char e_ident[16];
    uint16_t e_type;
    uint16_t e_machine;
    uint32_t e_version;
    uint64_t e_entry;
    uint64_t e_phoff;
    uint64_t e_shoff;
    uint32_t e_flags;
    uint16_t e_ehsize;
    uint16_t e_phentsize;
    uint16_t e_phnum;
    uint16_t e_shentsize;
    uint16_t e_shnum;
    uint16_t e_shstrndx;
} ad_ehdr_t;

typedef struct {
    uint32_t p_type;
    uint32_t p_flags;
    uint64_t p_offset;
    uint64_t p_vaddr;
    uint64_t p_paddr;
    uint64_t p_filesz;
    uint64_t p_memsz;
    uint64_t p_align;
} ad_phdr_t;

_Static_assert(sizeof(ad_ehdr_t) == 64, "Elf64_Ehdr layout");
_Static_assert(sizeof(ad_phdr_t) == 56, "Elf64_Phdr layout");

#define AD_PT_LOAD 1u
#define AD_PT_SCE_DYNLIBDATA 0x61000000u
#define AD_PT_SCE_RELRO 0x61000010u
#define AD_PT_SCE_COMMENT 0x6FFFFF00u
#define AD_PT_SCE_VERSION 0x6FFFFF01u
#define AD_SELF_ORBIS_MAGIC 0x1D3D154Fu
#define AD_SELF_PROSPERO_MAGIC 0xEEF51454u

#endif
