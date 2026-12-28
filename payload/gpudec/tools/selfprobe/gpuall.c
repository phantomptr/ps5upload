/* Decrypts every executable of the running PS5 or PS4 game, its update included:
   game open    copy them all (encrypted) to /data, load every segment
   game closed  have the GPU copy the segments out, check each file against the
                SHA-256 in its own header, save it, read it back and check again
   The CPU never reads a loaded segment. */
#define GPUFILE_NO_MAIN
#include "gpufile.c"
#include <sys/mount.h>
#include "sha256.h"
#include "gpudec.h"

#define ROOT  GPUDEC_WORK
#define ENC   ROOT "/encrypted"
#define MAX_FILES 4096    /* FINAL FANTASY X/X-2 has 1434 */
#define CHUNK 0x200000u
#define LOCK_STEP 0x1000000ul

typedef struct {
    char rel[512];  /* below SANDBOX, the mount's name first */
    off_t size;
    int fd, phnum, loaded;
    uint64_t elf_size; /* up to the last stored segment, which the digest covers */
    uint8_t digest[32];
    Elf64_Ehdr e;
    Elf64_Phdr p[MAX_SEG];
    uint8_t *seg[MAX_SEG];
} file_t;

/* What the dumper follows the run by and tells the user. SAY is for tests:
   DEC_QUIET leaves its text out of the build. */
#ifdef DEC_QUIET
static void TELL(const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    printf("> ");
    vprintf(fmt, ap);
    va_end(ap);
    printf("\n");
    fflush(stdout);
    usleep(150000);
}
#else
#define TELL SAY
#endif

static file_t *files;
static int count, room, too_many;
static char roots[2][32]; /* the game's mounts: PPSA12345-app0, or CUSA12345-app0 and -patch0 */
static int root_count;
static uint8_t *big;

static int add_file(const char *rel, off_t size) {
    if (strlen(rel) >= sizeof(files[0].rel)) return 0;
    if (count == room) {
        file_t *more = room < MAX_FILES ? realloc(files, (room + 128) * sizeof(*files)) : NULL;
        if (!more) return 0;
        files = more;
        room += 128;
    }
    memset(&files[count], 0, sizeof(files[0]));
    snprintf(files[count].rel, sizeof(files[0].rel), "%s", rel);
    files[count].fd = -1;
    files[count++].size = size;
    return 1;
}

static void find_files(const char *rel, int depth) {
    char dir[1200];
    struct dirent *e;
    snprintf(dir, sizeof(dir), SANDBOX "/%s", rel);
    DIR *d = opendir(dir);
    if (!d) return;
    while ((e = readdir(d))) {
        char r[512], p[1200];
        struct stat st;
        uint32_t magic = 0;
        if (e->d_name[0] == '.') continue;
        if ((size_t)snprintf(r, sizeof(r), "%s/%s", rel, e->d_name) >= sizeof(r)) { too_many = 1; continue; }
        snprintf(p, sizeof(p), SANDBOX "/%s", r);
        if (stat(p, &st)) continue;
        if (S_ISDIR(st.st_mode)) { if (depth < 8) find_files(r, depth + 1); continue; }
        const char *x = strrchr(e->d_name, '.');
        if (!x || (strcmp(x, ".prx") && strcmp(x, ".sprx") && strcmp(x, ".bin") && strcmp(x, ".elf") && strcmp(x, ".self"))) continue;
        int fd = open(p, O_RDONLY);
        if (fd < 0) continue;
        if (pread(fd, &magic, 4, 0) != 4) magic = 0;
        close(fd);
        if (magic != SELF_PROSPERO_MAGIC && magic != SELF_ORBIS_MAGIC) continue;
        if (!add_file(r, st.st_size)) too_many = 1;
    }
    closedir(d);
}

/* The dumper leaves a list when only some files of a dump are missing. 1 when
   there was one; it is gone afterwards, so that it never counts twice. */
static int listed_files(void) {
    char r[600], p[1200];
    FILE *l = fopen(GPUDEC_ONLY, "r");
    if (!l) return 0;
    while (fgets(r, sizeof(r), l)) {
        struct stat st;
        int ours = 0;
        r[strcspn(r, "\n")] = 0;
        for (int i = 0; i < root_count; i++) {
            size_t n = strlen(roots[i]);
            ours |= !strncmp(r, roots[i], n) && r[n] == '/';
        }
        snprintf(p, sizeof(p), SANDBOX "/%s", r);
        if (!ours || strstr(r, "/../") || stat(p, &st) || !S_ISREG(st.st_mode)) { TELL("NOTE not in the game: %s", r); continue; }
        if (!add_file(r, st.st_size)) too_many = 1;
    }
    fclose(l);
    unlink(GPUDEC_ONLY);
    return 1;
}

static int by_size(const void *a, const void *b) {
    off_t x = ((const file_t *)a)->size, y = ((const file_t *)b)->size;
    return x < y ? -1 : x > y;
}

static void make_dirs(char *path) {
    for (char *s = path + 1; (s = strchr(s, '/')); s++) { *s = 0; mkdir(path, 0755); *s = '/'; }
}

/* Open only while needed: a game can have more files than a process may open.
   A mapping keeps its file without that. */
static int open_copy(file_t *f) {
    char p[1200];
    snprintf(p, sizeof(p), ENC "/%s", f->rel);
    return (f->fd = open(p, O_RDONLY)) >= 0 ? 0 : -1;
}

static void close_copy(file_t *f) {
    if (f->fd >= 0) close(f->fd);
    f->fd = -1;
}

static int copy_in(file_t *f) {
    static uint8_t b[0x40000];
    char from[1200], to[1200];
    snprintf(from, sizeof(from), SANDBOX "/%s", f->rel);
    snprintf(to, sizeof(to), ENC "/%s", f->rel);
    make_dirs(to);
    int in = open(from, O_RDONLY), out = open(to, O_RDWR | O_CREAT | O_TRUNC, 0600);
    ssize_t n = -1;
    off_t done = 0;
    if (in >= 0 && out >= 0)
        while ((n = read(in, b, sizeof(b))) > 0 && write(out, b, n) == n) done += n;
    int ok = n == 0 && done == f->size && !fsync(out);
    if (in >= 0) close(in);
    if (out >= 0) close(out);
    return ok ? open_copy(f) : -1;
}

static int read_headers(file_t *f) {
    struct sce_self_header h;
    uint8_t info[0x40];
    if (pread(f->fd, &h, sizeof(h), 0) != sizeof(h) ||
        (h.magic != SELF_PROSPERO_MAGIC && h.magic != SELF_ORBIS_MAGIC)) return -1;
    off_t at = sizeof(h) + h.segment_count * sizeof(struct sce_self_segment_header);
    if (pread(f->fd, &f->e, sizeof(f->e), at) != sizeof(f->e) || memcmp(f->e.e_ident, ELFMAG, 4) ||
        f->e.e_phnum > MAX_SEG || f->e.e_phoff != sizeof(f->e)) return -1;
    at += sizeof(f->e);
    f->phnum = f->e.e_phnum;
    ssize_t n = f->phnum * sizeof(f->p[0]);
    if (pread(f->fd, f->p, n, at) != n) return -1;
    at = (at + n + 15) & ~15l;
    if (pread(f->fd, info, sizeof(info), at) != sizeof(info)) return -1;
    memcpy(f->digest, info + 0x20, 32);
    for (int i = 0; i < f->phnum; i++) {
        const Elf64_Phdr *p = &f->p[i];
        if (!wanted(p) && p->p_type != PT_SCE_VERSION) continue;
        if (p->p_offset > 0x40000000 || p->p_filesz > 0x40000000) return -1;
        if (p->p_offset + p->p_filesz > f->elf_size) f->elf_size = p->p_offset + p->p_filesz;
    }
    return f->elf_size >= sizeof(f->e) + n ? 0 : -1;
}

static void drop(file_t *f) {
    for (int i = 0; i < f->phnum; i++)
        if (f->seg[i]) { munmap(f->seg[i], f->p[i].p_filesz); f->seg[i] = NULL; }
    f->loaded = 0;
}

static int load_segments(file_t *f) {
    for (int x = 0; x < 2; x++) /* data first, code last */
        for (int i = 0; i < f->phnum; i++) {
            const uint64_t len = f->p[i].p_filesz;
            if (!wanted(&f->p[i]) || !!(f->p[i].p_flags & PF_X) != x) continue;
            uint8_t *m = map_self_segment(f->fd, &f->p[i], i);
            if (m == MAP_FAILED) { TELL("NOTE skipped %s: segment %d map refused, errno %d", f->rel, i, errno); drop(f); return -1; }
            f->seg[i] = m;
            for (uint64_t o = 0; o < len; o += LOCK_STEP) {
                uint64_t n = len - o < LOCK_STEP ? len - o : LOCK_STEP;
                if (len > LOCK_STEP) TELL(".");     /* a sign of life, the dumper waits for it */
                if (mlock(m + o, n)) {
                    TELL("NOTE skipped %s: segment %d page in refused at %lx, errno %d", f->rel, i, (unsigned long)o, errno);
                    drop(f);
                    return -1;
                }
            }
        }
    f->loaded = 1;
    return 0;
}

static int load(file_t *f) {
    if (open_copy(f)) { TELL("NOTE skipped %s: open: errno %d", f->rel, errno); return -1; }
    int rc = load_segments(f);
    close_copy(f);
    return rc;
}

static int64_t big_phys = -1;

int sceKernelReleaseDirectMemory(int64_t, size_t);

/* Only after every job has finished: the GPU must not hold on to any of it. */
static void gpu_release(void) {
    int a = munmap(big, CHUNK), b = sceKernelReleaseDirectMemory(big_phys, CHUNK);
    int c = munmap(gpu_mem, GPU_BYTES), d = sceKernelReleaseDirectMemory(gpu_phys, GPU_BYTES);
    munmap(plain, COPY_LEN);
    big = gpu_mem = plain = NULL;
    SAY("GPU memory released: %x %x %x %x", a, b, c, d);
    if (a || b || c || d) TELL("CLEANUP failed");
}

static int big_start(void) {
    void *map = NULL;
    if (sceKernelAllocateDirectMemory(0, sceKernelGetDirectMemorySize(), CHUNK, 0x200000, 12, &big_phys) ||
        sceKernelMapDirectMemory(&map, CHUNK, 0x33, 0, big_phys, 0x200000)) return -1;
    big = map;
    memset(big, FILL, CHUNK);
    flush(big, CHUNK);
    return gpu_sees("large buffer", big, CHUNK) ? 0 : -1;
}

static int gpu_chunk(const uint8_t *src, uint8_t *dst, uint32_t n) {
    uint8_t *m = gpu_mem;
    size_t words = layout_big(m, (uint64_t)m, (uint64_t)plain, (uint64_t)src, (uint64_t)big, (n + 3) & ~3u);
    flush(m, GPU_BYTES);
    submission_t s = {m + OFF_CMD, (uint32_t)words, 0, {0}};
    deadline(10);
    int rc = agc_submit(&s), rs = rc ? 0 : agc_suspend();
    deadline(0);
    int ta = rc ? -1 : wait_mark(m, OFF_MARK_A, MARK_A, 3000), tb = rc ? -1 : wait_mark(m, OFF_MARK_B, MARK_B, 3000);
    if (rc || ta < 0 || tb < 0) { SAY("job failed: submit %08x suspend %08x, copies %d %d", rc, rs, ta, tb); return -1; }
    flush(m, GPU_BYTES);
    flush(big, CHUNK);
    if (layout_bad(m, OFF_DST_A)) { SAY("the control copy is wrong"); return -1; }
    memcpy(dst, big, n);
    return 0;
}

/* sce_sys/about/right.sprx, which Sony puts into every PS5 game, never has the
   SHA-256 its header names: that seems to cover the section table too, which
   the SELF leaves out. This is what the one with that header decrypts to, as
   found in a dump that runs, so the same result is as good as a match. */
static int known_good(const file_t *f, const uint8_t *got) {
    static const uint8_t header[32] = {
        0xc6, 0x84, 0x7f, 0xce, 0x74, 0x14, 0x66, 0x08, 0x0a, 0xd5, 0x8a, 0xe8, 0x84, 0x2a, 0xf8, 0x85,
        0xe4, 0x5b, 0xc1, 0x33, 0xfd, 0x91, 0xd3, 0xa8, 0x47, 0x15, 0x02, 0x3a, 0x8b, 0x99, 0xeb, 0x81};
    static const uint8_t elf[32] = {
        0xdc, 0xc9, 0x69, 0x9c, 0xdb, 0x03, 0x68, 0xff, 0xc9, 0x26, 0x23, 0xc1, 0xcc, 0xb8, 0xba, 0x23,
        0x27, 0xe7, 0x5d, 0x9b, 0xd6, 0x76, 0xd1, 0x76, 0xc7, 0x47, 0x0e, 0x94, 0xaa, 0x17, 0x26, 0x1a};
    /* The PS4 one matches its header in some games and not in others (FINAL
       FANTASY X/X-2), with the same result. As that was verified, it is enough. */
    static const uint8_t ps4[32] = {
        0x1f, 0x71, 0x90, 0x5f, 0x68, 0x46, 0x0f, 0xea, 0xc9, 0xca, 0x27, 0x33, 0xe3, 0xb0, 0x4f, 0x92,
        0xce, 0x8a, 0x99, 0xdd, 0x53, 0xd5, 0x72, 0xeb, 0x07, 0x4b, 0xf8, 0xf7, 0x1a, 0x43, 0x4c, 0x6a};
    static const char name[] = "/sce_sys/about/right.sprx";
    const size_t n = strlen(f->rel), m = sizeof(name) - 1;
    if (n > m && !strcmp(f->rel + n - m, name) && !memcmp(got, ps4, 32)) return 1;
    return !memcmp(f->digest, header, 32) && !memcmp(got, elf, 32);
}

/* 1 good, 0 bad, -1 the GPU cannot be used any more */
static int finish(file_t *f) {
    static uint8_t again[0x100000];
    uint8_t got[32];
    char path[1300];
    int good = 0, cut = 0;
    uint8_t *elf = mmap(NULL, f->elf_size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0);
    if (elf == MAP_FAILED) { TELL("NOTE skipped %s: no memory", f->rel); return 0; }
    if (open_copy(f)) { TELL("NOTE skipped %s: open: errno %d", f->rel, errno); goto out; }
    for (int i = 0; i < f->phnum; i++) {
        const Elf64_Phdr *p = &f->p[i];
        if (p->p_type == PT_SCE_VERSION && p->p_filesz &&
            pread(f->fd, elf + p->p_offset, p->p_filesz, f->size - p->p_filesz) != (ssize_t)p->p_filesz) { TELL("NOTE skipped %s: version not readable", f->rel); goto out; }
        if (!f->seg[i]) continue;
        if (!gpu_admit(f->rel, f->seg[i], p->p_filesz)) { TELL("NOTE skipped %s: segment %d not in the GPU's map", f->rel, i); goto out; }
        for (uint64_t o = 0; o < p->p_filesz; o += CHUNK)
            if (gpu_chunk(f->seg[i] + o, elf + p->p_offset + o, p->p_filesz - o < CHUNK ? p->p_filesz - o : CHUNK)) {
                good = -1;
                goto out;
            }
    }
    memcpy(elf, &f->e, sizeof(f->e));
    memcpy(elf + sizeof(f->e), f->p, f->phnum * sizeof(f->p[0]));
    drop(f);
    sha256(elf, f->elf_size, got);
    good = !memcmp(got, f->digest, 32) || known_good(f, got);
    cut = !good && gpudec_cut_off(f->e.e_shoff, f->e.e_shnum, f->e.e_shentsize, f->elf_size);
    if (!good) {        /* what known_good() would need to know this file */
        char want[65], have[65];
        for (int i = 0; i < 32; i++) {
            snprintf(want + 2 * i, 3, "%02x", f->digest[i]);
            snprintf(have + 2 * i, 3, "%02x", got[i]);
        }
        TELL("NOTE hashes of %s: header %s, decrypted %s", f->rel, want, have);
    }
    snprintf(path, sizeof(path), ROOT "/%s%s", f->rel, good ? "" : ".unverified");
    make_dirs(path);
    int fd = open(path, O_RDWR | O_CREAT | O_TRUNC, 0644), saved = fd >= 0;
    for (uint64_t o = 0; saved && o < f->elf_size; ) {
        ssize_t n = write(fd, elf + o, f->elf_size - o < 0x100000 ? f->elf_size - o : 0x100000);
        if (n <= 0) saved = 0; else o += n;
    }
    if (saved) saved = !fsync(fd) && !lseek(fd, 0, SEEK_SET);
    for (uint64_t o = 0; saved && o < f->elf_size; ) {
        ssize_t n = read(fd, again, f->elf_size - o < sizeof(again) ? f->elf_size - o : sizeof(again));
        if (n <= 0 || memcmp(again, elf + o, n)) saved = 0; else o += n;
    }
    if (fd >= 0) close(fd);
    TELL("%s %s, %lu bytes, %s", good ? "GOOD" : cut ? "PART" : "BAD ", f->rel, (unsigned long)f->elf_size, saved ? "saved" : "NOT SAVED");
    if (!saved) good = 0;
out:
    close_copy(f);
    munmap(elf, f->elf_size);
    return good;
}

static void forget_copies(void) {
    char p[1200];
    for (int i = 0; i < count; i++) {
        close_copy(&files[i]);
        snprintf(p, sizeof(p), ENC "/%s", files[i].rel);
        unlink(p);
    }
}

static int find_roots(void) {
    static const char *const ids[] = {"PPSA", "CUSA"};
    struct dirent *e;
    for (int k = 0; k < 2 && !root_count; k++) {
        DIR *d = opendir(SANDBOX);
        if (!d) return -1;
        while (!root_count && (e = readdir(d)))
            if (!strncmp(e->d_name, ids[k], 4) && strlen(e->d_name) == 14 && !strcmp(e->d_name + 9, "-app0"))
                snprintf(roots[root_count++], sizeof(roots[0]), "%s", e->d_name);
        closedir(d);
    }
    if (!root_count) return -1;
    if (roots[0][0] == 'C') {
        char p[128];
        struct stat st;
        snprintf(roots[1], sizeof(roots[1]), "%.9s-patch0", roots[0]);
        snprintf(p, sizeof(p), SANDBOX "/%s", roots[1]);
        if (!stat(p, &st) && S_ISDIR(st.st_mode)) root_count = 2;
    }
    return 0;
}

static int still_mounted(void) {
    int n = 0;
    for (int i = 0; i < root_count; i++) {
        char p[128];
        struct stat st;
        snprintf(p, sizeof(p), SANDBOX "/%s", roots[i]);
        if (!stat(p, &st) || errno != ENOENT) n++;
    }
    return n;
}

static int wait_gone(void) {
    TELL("CLOSE THE GAME NOW");
    int left = 300, gone = 0;
    while (left-- > 0 && gone < 3) { sleep(1); gone = game_process() == 0 ? gone + 1 : 0; }
    if (gone < 3) { TELL("STOP the game was not closed in 5 minutes"); return -1; }
    TELL("game closed");
    sleep(20);
    if (game_process() != 0) { TELL("STOP a game is running again"); return -1; }
    if (still_mounted()) { TELL("STOP the game's files are still mounted"); return -1; }
    SAY("the game's files are unmounted");
    return 0;
}

int main(void) {
    struct statfs fs;
    uint64_t total = 0, held = 0, need = 0;
    int good = 0, loaded = 0, refused = 0;
    signal(SIGPIPE, SIG_IGN);
    signal(SIGALRM, stalled);
    SAY("START GPU ALL fw %08x", kernel_get_fw_version());
    if (!gpudec_firmware(kernel_get_fw_version() >> 16)) { TELL("STOP not for this firmware"); return 1; }
    if (find_roots() || game_process() != 1) { TELL("STOP no game is running"); return 1; }

    TELL("STEP A executables of %s", roots[0]);
    if (!listed_files())
        for (int i = 0; i < root_count; i++) find_files(roots[i], 0);
    qsort(files, count, sizeof(files[0]), by_size);
    for (int i = 0; i < count; i++) total += files[i].size;
    TELL("%d files, %lu MB", count, (unsigned long)(total >> 20));
    if (!count || too_many) { TELL("STOP %s", too_many ? "too many executables" : "error 1"); return 1; }
    mkdir(ROOT, 0755);
    need = total * 3 + (256ul << 20); /* copies, results, room to spare */
    if (statfs(ROOT, &fs)) { TELL("STOP free space unknown, errno %d", errno); return 1; }
    uint64_t space = (uint64_t)fs.f_bavail * fs.f_bsize;
    SAY("free space %lu MB, wanted %lu MB", (unsigned long)(space >> 20), (unsigned long)(need >> 20));
    if (space < need) { TELL("STOP not enough space on the console: %lu MB free, %lu MB needed", (unsigned long)(space >> 20), (unsigned long)(need >> 20)); return 1; }
    for (int i = 0; i < count; i++)
        if (copy_in(&files[i])) { TELL("STOP copying %s, errno %d", files[i].rel, errno); forget_copies(); return 1; }
        else if (read_headers(&files[i])) { TELL("STOP error 2: %s", files[i].rel); forget_copies(); return 1; }
        else close_copy(&files[i]);
    SAY("all copied");

    SAY("STEP B game open: load, smallest first. This is the risky part");
    if (init() || !in_data(vnodepagerops_addr) || !in_data(selfpagerops_addr)) { TELL("STOP error 3"); forget_copies(); return 1; }
    uint64_t authid = kernel_get_ucred_authid(-1);
    if (!authid || kernel_set_ucred_authid(-1, SHELLCORE_AUTHID)) { TELL("STOP error 4"); forget_copies(); return 1; }
    for (int i = 0; i < count && refused < 3; i++) {
        SAY("%s, %lu KB", files[i].rel, (unsigned long)(files[i].size >> 10));
        /* every line takes a moment, and the game has to stay open meanwhile */
        if (count <= 128 || i % 16 == 0) TELL("load %d of %d: %s, %lu KB", i + 1, count, files[i].rel, (unsigned long)(files[i].size >> 10));
        if (load(&files[i])) refused++;
        else { loaded++; held += files[i].elf_size; }
    }
    int back = kernel_set_ucred_authid(-1, authid);
    TELL("NOTE %d of %d loaded, %lu MB", loaded, count, (unsigned long)(held >> 20));
    SAY("%d of %d loaded, %lu MB held", loaded, count, (unsigned long)(held >> 20));
    if (!loaded || back) { TELL("STOP error 5 (%d)", back); forget_copies(); return 1; }

    if (wait_gone()) { for (int i = 0; i < count; i++) drop(&files[i]); forget_copies(); return 1; }
    if (gpu_start()) {
        /* plain is the last thing it makes before it looks for them */
        if (plain && plain != MAP_FAILED && !gpu_root) TELL("NOTE the GPU's records are not at data+%lx on this firmware", GPU_RECORDS);
        TELL("STOP error 6");
        return 1;
    }
    if (big_start()) { TELL("STOP error 7"); return 1; }
    /* the same in every run of one boot, unless a run left memory behind */
    SAY("GPU memory at %lx and %lx", (unsigned long)gpu_phys, (unsigned long)big_phys);
    quiet = 1;
    TELL("STEP C");
    for (int i = 0; i < count; i++) {
        if (!files[i].loaded) continue;
        int rc = finish(&files[i]);
        if (rc < 0) { TELL("STOP error 8 after %d good files. Restart the PS5.", good); return 3; }
        good += rc;
    }
    gpu_release();
    forget_copies();
    TELL("END %d of %d", good, count);
    return 0;
}
