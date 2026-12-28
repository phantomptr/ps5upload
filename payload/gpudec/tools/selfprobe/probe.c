/* Finds out where decrypting takes a console down, without dumping anything.
 *
 * Built as it is, it only looks: no write to the pager table, no SELF mapping.
 * With -DPROBE_WRITE it then does what the dumper does, one step at a time,
 * the harmless ones first. Every step is announced before it is taken, on
 * stdout (the socket the payload was sent through) and in the kernel log.
 * Nothing is written to any drive. It uses the dumper's own selfpager.c.
 */
#include <dirent.h>
#include <fcntl.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <ps5/klog.h>

#ifdef DEC_QUIET    /* no text, but the pause that comes with it stays */
#include "webhb.h"
#define write_log(p, ...) do { if (0) (write_log)(p, __VA_ARGS__); usleep(150000); } while (0)
#endif
#include "../../source/selfpager.c"
#undef write_log

#define SHELLCORE_AUTHID 0x4801000000000013ULL
#define SANDBOX "/mnt/sandbox/pfsmnt"
#define SYSLIB  "/system/common/lib/libkernel.sprx"
#define DATA_SPAN 0x4000000ul

int  g_enable_logging = 1;
char g_log_path[512] = "socket";

int write_log(const char *path, const char *fmt, ...) {
    char msg[600];
    va_list ap;
    (void)path;
    va_start(ap, fmt);
    vsnprintf(msg, sizeof(msg), fmt, ap);
    va_end(ap);
    size_t n = strlen(msg);
    while (n && msg[n - 1] == '\n') msg[--n] = '\0';
    printf("PROBE %s\n", msg);
    fflush(stdout);
    klog_printf("PROBE %s\n", msg);
    usleep(150000);             /* let it leave the console before the next step */
    return 0;
}
#ifdef DEC_QUIET
#define SAY(...) do { if (0) write_log(g_log_path, __VA_ARGS__); usleep(150000); } while (0)
#else
#define SAY(...) write_log(g_log_path, __VA_ARGS__)
#endif

/* Addresses as offsets, so that two consoles can be compared. */
static void say_ptr(const char *what, int i, uint64_t v) {
    uint64_t d = KERNEL_ADDRESS_DATA_BASE, t = KERNEL_ADDRESS_TEXT_BASE;
    if (v >= d && v < d + DATA_SPAN) SAY("%s[%d] = data+0x%lx", what, i, (unsigned long)(v - d));
    else if (v >= t && v < d)        SAY("%s[%d] = text+0x%lx", what, i, (unsigned long)(v - t));
    else                             SAY("%s[%d] = %s", what, i, v ? "elsewhere" : "0");
}

static int in_data(uint64_t v) {
    uint64_t d = KERNEL_ADDRESS_DATA_BASE;
    return v >= d && v < d + DATA_SPAN;
}

static int look_at_table(void) {
    int rc = init();
    SAY("init = %d", rc);
    if (rc) return -1;
    for (int i = 0; i < 10; i++)
        say_ptr("pagertab", i, kernel_getlong(pagertab_addr + i * 8));
    if (!in_data(vnodepagerops_addr) || !in_data(selfpagerops_addr)) {
        SAY("STOP: the ops are not in kernel data");
        return -1;
    }
    for (int i = 0; i < 10; i++) say_ptr("vnode_ops", i, kernel_getlong(vnodepagerops_addr + i * 8));
    for (int i = 0; i < 10; i++) say_ptr("self_ops", i, kernel_getlong(selfpagerops_addr + i * 8));
    return 0;
}

/* Plain reads, nothing is mapped. */
static void look_at_self(const char *path) {
    struct sce_self_header h;
    struct stat st;
    int fd = open(path, O_RDONLY);
    if (fd < 0) { SAY("open %s: errno %d", path, errno); return; }
    if (fstat(fd, &st) || pread(fd, &h, sizeof(h), 0) != sizeof(h)) { SAY("read %s: errno %d", path, errno); close(fd); return; }
    SAY("FILE %s size %ld magic %08x ver %x mode %x attr %x key %x hdr %x meta %x segs %d flags %x", path,
        (long)st.st_size, h.magic, h.version, h.mode, h.attributes, h.key_type, h.header_size,
        h.metadata_size, h.segment_count, h.flags);
    if ((h.magic != SELF_PROSPERO_MAGIC && h.magic != SELF_ORBIS_MAGIC) || h.segment_count > 64) { close(fd); return; }
    for (int i = 0; i < h.segment_count; i++) {
        struct sce_self_segment_header s;
        if (pread(fd, &s, sizeof(s), sizeof(h) + i * sizeof(s)) != sizeof(s)) break;
        SAY("  self seg %d flags %lx off %lx csize %lx usize %lx", i, (unsigned long)s.flags,
            (unsigned long)s.offset, (unsigned long)s.compressed_size, (unsigned long)s.uncompressed_size);
    }
    Elf64_Ehdr e;
    off_t at = sizeof(h) + h.segment_count * sizeof(struct sce_self_segment_header);
    if (pread(fd, &e, sizeof(e), at) == sizeof(e) && e.e_phnum <= 64) {
        for (int i = 0; i < e.e_phnum; i++) {
            Elf64_Phdr p;
            if (pread(fd, &p, sizeof(p), at + sizeof(e) + i * sizeof(p)) != sizeof(p)) break;
            SAY("  phdr %d type %x flags %x off %lx va %lx fsz %lx msz %lx align %lx", i, (unsigned)p.p_type,
                (unsigned)p.p_flags, (unsigned long)p.p_offset, (unsigned long)p.p_vaddr,
                (unsigned long)p.p_filesz, (unsigned long)p.p_memsz, (unsigned long)p.p_align);
        }
    }
    close(fd);
}

/* The smallest .prx of the running game: the least that can go wrong. */
static int find_game(char *prx, char *eboot, size_t size) {
    char dir[512];
    int found = 0;
    long best = 0;
    DIR *d = opendir(SANDBOX);
    struct dirent *e;
    if (!d) return -1;
    while (!found && (e = readdir(d)))
        if (!strncmp(e->d_name, "PPSA", 4) && strlen(e->d_name) == 14 && !strcmp(e->d_name + 9, "-app0")) {
            snprintf(dir, sizeof(dir), SANDBOX "/%s", e->d_name);
            found = 1;
        }
    closedir(d);
    if (!found) return -1;
    snprintf(eboot, size, "%s/eboot.bin", dir);
    prx[0] = '\0';
    static const char *subs[] = { "prx", "sce_module" };
    for (int i = 0; i < 2; i++) {
        char sub[600];
        snprintf(sub, sizeof(sub), "%s/%s", dir, subs[i]);
        if (!(d = opendir(sub))) continue;
        while ((e = readdir(d))) {
            char p[900];
            struct stat st;
            const char *ext = strrchr(e->d_name, '.');
            if (!ext || strcmp(ext, ".prx")) continue;
            snprintf(p, sizeof(p), "%s/%s", sub, e->d_name);
            if (stat(p, &st) == 0 && (!best || st.st_size < best)) { best = st.st_size; snprintf(prx, size, "%s", p); }
        }
        closedir(d);
    }
    return prx[0] ? 0 : -1;
}

#ifdef PROBE_WRITE
#ifndef PROBE_INSPECT
/* One mapping: announced, paged in, touched, unmapped. */
static int try_segment(int fd, Elf64_Phdr *p, int i) {
    SAY("  segment %d (flags %x, 0x%lx bytes): map", i, (unsigned)p->p_flags, (unsigned long)p->p_filesz);
    volatile uint8_t *m = map_self_segment(fd, p, i);
    if (m == MAP_FAILED) { SAY("  segment %d: map refused, errno %d", i, errno); return -1; }
    SAY("  segment %d: page in", i);
    int rc = mlock((void *)m, p->p_filesz);
    if (rc) SAY("  segment %d: page in refused, errno %d", i, errno);
    else {
        SAY("  segment %d: read", i);
        SAY("  segment %d: first byte %02x", i, m[0]);
    }
    SAY("  segment %d: unmap", i);
    munmap((void *)m, p->p_filesz);
    SAY("  segment %d: done", i);
    return rc;
}
#endif

#ifdef PROBE_INSPECT
/* Reads the page tables to see how a decrypted page is mapped, in this process
   and in the kernel's direct map (DMAP). A page that carries the execute-only
   bit in either place is never read here. */
extern unsigned long KERNEL_ADDRESS_DMAP_BASE;   /* in the crt, not in its header */
#define PTE_V     1ul
#define PTE_PS    0x80ul
#define PTE_XO    (1ul << 58)
#define PTE_FRAME 0xffffffffff000ul

typedef struct { uint64_t pte, paddr; int shift; } walk_t;

static int walk(int pid, uint64_t va, walk_t *w) {
    static uint64_t own_pml4, own_cr3;
    uint64_t vmspace, pml4 = own_pml4, cr3 = own_cr3, pte;
    if (pid != getpid() || !own_pml4) {
        intptr_t proc = kernel_get_proc(pid);
        if (!proc || kernel_copyout(proc + KERNEL_OFFSET_PROC_P_VMSPACE, &vmspace, 8) ||
            kernel_copyout(vmspace + KERNEL_OFFSET_VMSPACE_VM_PMAP + 0x20, &pml4, 8) ||
            kernel_copyout(vmspace + KERNEL_OFFSET_VMSPACE_VM_PMAP + 0x28, &cr3, 8)) return -1;
        if (pid == getpid()) { own_pml4 = pml4; own_cr3 = cr3; }
    }
    pte = cr3;
    for (int shift = 39; shift >= 12; shift -= 9) {
        if (kernel_copyout(pml4 - cr3 + (pte & PTE_FRAME) + ((va >> shift) & 511) * 8, &pte, 8)) return -1;
        if (!(pte & PTE_V)) return -1;
        if (shift == 12 || (shift < 39 && (pte & PTE_PS))) {
            w->pte = pte;
            w->shift = shift;
            w->paddr = (pte & PTE_FRAME & ~((1ul << shift) - 1)) | (va & ((1ul << shift) - 1));
            return 0;
        }
    }
    return -1;
}

static int inspect_segment(int fd, Elf64_Phdr *p, int i, int may_read) {
    static uint8_t a[4096], b[4096];
    walk_t u, d;
    int xo = 1;
    SAY("  segment %d (flags %x, 0x%lx bytes): map", i, (unsigned)p->p_flags, (unsigned long)p->p_filesz);
    uint8_t *m = map_self_segment(fd, p, i);
    if (m == MAP_FAILED) { SAY("  segment %d: map refused, errno %d", i, errno); return -1; }
    SAY("  segment %d: vm protection %x, page in", i, kernel_get_vmem_protection(getpid(), (intptr_t)m, 0x4000));
    if (mlock(m, p->p_filesz)) { SAY("  segment %d: page in refused, errno %d", i, errno); munmap(m, p->p_filesz); return -1; }
    /* flags only, the frame number says nothing useful */
    if (walk(getpid(), (uint64_t)m, &u)) SAY("  segment %d: no page table entry for it", i);
    else {
        SAY("  segment %d: process entry flags %016lx, %d KB page, execute-only %s", i,
            (unsigned long)(u.pte & ~PTE_FRAME), 1 << (u.shift - 10), u.pte & PTE_XO ? "YES" : "no");
        if (walk(0, KERNEL_ADDRESS_DMAP_BASE + u.paddr, &d)) SAY("  segment %d: not in the direct map", i);
        else {
            SAY("  segment %d: direct map flags %016lx, %d KB page, execute-only %s, same memory %s", i,
                (unsigned long)(d.pte & ~PTE_FRAME), 1 << (d.shift - 10), d.pte & PTE_XO ? "YES" : "no",
                d.paddr == u.paddr ? "yes" : "NO");
            xo = ((u.pte | d.pte) & PTE_XO) != 0 || d.paddr != u.paddr;
        }
    }
    size_t n = p->p_filesz < sizeof(a) ? p->p_filesz : sizeof(a);
    if (!may_read) SAY("  segment %d: NOT read, by design", i);
    else if (xo)   SAY("  segment %d: NOT read, protected or unclear", i);
    else {
        SAY("  segment %d: read it directly", i);
        memcpy(a, m, n);
        SAY("  segment %d: read it through the direct map", i);
        int rc = kernel_copyout(KERNEL_ADDRESS_DMAP_BASE + u.paddr, b, n);
        SAY("  segment %d: rc %d, both ways %s", i, rc, !rc && !memcmp(a, b, n) ? "AGREE" : "DIFFER");
    }
    SAY("  segment %d: unmap", i);
    munmap(m, p->p_filesz);
    return 0;
}
#endif

/* The dumper goes through a file front to back. Here the segments without
   the execute flag come first, so a crash tells code and data apart. */
static int try_file(const char *path, int read_code) {
    struct sce_self_header h;
    Elf64_Ehdr e;
    Elf64_Phdr p[64];
    int fd = open(path, O_RDONLY), rc = 0;
    if (fd < 0) { SAY("open %s: errno %d", path, errno); return -1; }
    off_t at = 0;
    if (pread(fd, &h, sizeof(h), 0) != sizeof(h) ||
        (h.magic != SELF_PROSPERO_MAGIC && h.magic != SELF_ORBIS_MAGIC) ||
        (at = sizeof(h) + h.segment_count * sizeof(struct sce_self_segment_header),
         pread(fd, &e, sizeof(e), at) != sizeof(e)) || e.e_phnum > 64 ||
        pread(fd, p, e.e_phnum * sizeof(p[0]), at + sizeof(e)) != (ssize_t)(e.e_phnum * sizeof(p[0]))) {
        SAY("%s: headers not readable", path);
        close(fd);
        return -1;
    }
    for (int code = 0; code < 2 && !rc; code++)
        for (int i = 0; i < e.e_phnum && !rc; i++)
            if (p[i].p_filesz && !!(p[i].p_flags & PF_X) == code &&
                (p[i].p_type == PT_LOAD || p[i].p_type == PT_SCE_DYNLIBDATA ||
                 p[i].p_type == PT_SCE_RELRO || p[i].p_type == PT_SCE_COMMENT))
#ifdef PROBE_INSPECT
                rc = inspect_segment(fd, &p[i], i, !code || read_code);
#else
                rc = try_segment(fd, &p[i], i);
#endif
    close(fd);
    return rc;
}
#endif

int main(void) {
    signal(SIGPIPE, SIG_IGN);   /* the sender may hang up; the kernel log still gets it all */
    static char prx[1024], eboot[1024];
    SAY("START %s fw %x",
#if defined(PROBE_INSPECT)
        "INSPECT",
#elif defined(PROBE_WRITE)
        "STEPS",
#else
        "READ-ONLY",
#endif
        kernel_get_fw_version());

    int table_ok = look_at_table() == 0;
    int have_game = find_game(prx, eboot, sizeof(prx)) == 0;
    look_at_self(SYSLIB);
    if (have_game) { look_at_self(prx); look_at_self(eboot); }
    else SAY("no PS5 game is running");

#ifdef PROBE_WRITE
    intptr_t entry = pagertab_addr + pagertab_vnodepagerops_index * 8;
    if (!table_ok || !have_game) { SAY("STOP: not going on"); return 1; }

    SAY("STEP 0: take the dumper's authid");
    if (kernel_set_ucred_authid(-1, SHELLCORE_AUTHID)) { SAY("STOP: failed"); return 1; }

    SAY("STEP 1: write the vnode entry with the value it has");
    int rc = kernel_setlong(entry, vnodepagerops_addr);
    int same = kernel_getlong(entry) == (uint64_t)vnodepagerops_addr;
    SAY("STEP 1 survived: rc %d, reads back %s", rc, same ? "right" : "WRONG");
    if (rc || !same) { SAY("STOP: the table cannot be written"); return 1; }

    SAY("STEP 2: swap the entry and put it back, nothing mapped");
    rc = kernel_setlong(entry, selfpagerops_addr);
    int back = kernel_setlong(entry, vnodepagerops_addr);
    same = kernel_getlong(entry) == (uint64_t)vnodepagerops_addr;
    SAY("STEP 2 survived: rc %d/%d, restored %s", rc, back, same ? "yes" : "NO");
    if (rc || back || !same) { SAY("STOP"); return 1; }

    char right[1100];
    snprintf(right, sizeof(right), "%.*s/sce_sys/about/right.sprx", (int)(strrchr(eboot, '/') - eboot), eboot);
    const char *files[] = { SYSLIB, right, prx };
    static const char *what[] = { "a system library", "right.sprx, in the game but without the game's key type",
                                  "the game's smallest module" };
#ifdef PROBE_INSPECT
    int count = 2;      /* only files whose mapping is known to be survivable */
#else
    int count = 3;
#endif
    for (int i = 0; i < count; i++) {
        SAY("STEP %d: %s: %s", i + 3, what[i], files[i]);
        if (try_file(files[i], i == 0)) { SAY("STOP: refused, but no crash"); return 1; }
        SAY("STEP %d survived", i + 3);
    }
#else
    (void)table_ok;
#endif
    SAY("END");
    return 0;
}
