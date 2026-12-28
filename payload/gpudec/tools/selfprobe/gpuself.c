/* Decrypts while a game is open, uses the GPU after it has been closed: the
   graphics library resets the GPU under a running game.
   Game open: copies right.sprx (still encrypted) to /data and loads a readable
   and the protected segment from there. Pages of the game's own files would
   keep its mount busy, and ShellCore aborts when it cannot unmount a game.
   Game closed: asks for GPU access to both and has the GPU copy the readable
   one. With PROBE_READ_LOCKED the GPU then copies the protected one, 64 bytes
   first, and the result is printed; without it nothing reads that segment. The
   CPU never touches it. One run per boot. */
#define PROBE_WRITE
#define PROBE_INSPECT
#define SELFPAGER_ALLOW_14XX
#define main steps_main
#include "probe.c"
#undef main
#ifdef DEC_QUIET
#define main static __attribute__((unused)) gpucopy_main
#else
#define main gpucopy_main
#endif
#include "gpucopy.c"
#undef main
#include "gpuwalk.h"
#include <sys/sysctl.h>

#define GPU_R 0x10
int sceKernelMprotect(void *, size_t, int);
intptr_t kernel_get_vmem_entry(int pid, unsigned long addr); /* in the SDK crt, not in its header */

#define GPU_RECORDS 0x2EFA570ul /* data offset, one 0x100 byte record per GPU address space */
#define VMSPACE_VMID 0x1ec
#define ENTRY_NEXT_START 0x20
#define ENTRY_PROT 0x64
#define ENTRY_MAX  0x66

static int quiet; /* only report what goes wrong */
static uint64_t gpu_root;

static int rd64(uint64_t a, uint64_t *o) {
    if (a < 0xffff800000000000ull) return -1;
    return kernel_copyout(a, o, 8) ? -1 : 0;
}

static int prot_of(void *p) { return kernel_get_vmem_protection(getpid(), (intptr_t)p, 0x4000); }

static int find_gpu_tables(void) {
    uint64_t vmspace = 0, rec[8];
    int vmid = -1;
    intptr_t proc = kernel_get_proc(getpid());
    if (!proc || kernel_copyout(proc + KERNEL_OFFSET_PROC_P_VMSPACE, &vmspace, 8) ||
        kernel_copyout(vmspace + VMSPACE_VMID, &vmid, 4)) return -1;
    SAY("GPU address space number %d", vmid);
    if (vmid < 1 || vmid > 15) return -1;
    if (kernel_copyout(KERNEL_ADDRESS_DATA_BASE + GPU_RECORDS + vmid * 0x100ul, rec, sizeof(rec))) return -1;
    SAY("record: number %d, start %lx, root %s", (int)rec[0], (unsigned long)rec[1],
        rec[7] >= 0xffff800000000000ull ? "looks right" : "WRONG");
    if ((int)rec[0] != vmid || rec[7] < 0xffff800000000000ull || (rec[7] & 0xfff)) return -1;
    gpu_root = rec[7];
    return 0;
}

/* Every page of the range must be the same memory for GPU and CPU. */
static int gpu_sees(const char *what, void *p, size_t len) {
    for (size_t o = 0; o < len; o += 0x1000) {
        gpuwalk_t g;
        walk_t c;
        int rc = gpu_walk(rd64, KERNEL_ADDRESS_DMAP_BASE, gpu_root, (uint64_t)p + o, &g);
        int rd = walk(getpid(), (uint64_t)p + o, &c);
        if (!rc && !rd && g.phys == c.paddr) {
            if (!o && !quiet) SAY("%s: GPU and CPU agree, %d KB pages, entry flags %lx", what, 1 << (g.shift - 10),
                        (unsigned long)(g.entry[g.levels - 1] & ~GPU_ADDR));
            continue;
        }
        SAY("%s: +%lx GPU %s (%lx), CPU %s (%lx)", what, (unsigned long)o,
            rc < 0 ? "table not understood" : rc ? "not mapped" : "mapped", (unsigned long)g.phys,
            rd ? "not mapped" : "mapped", rd ? 0ul : (unsigned long)c.paddr);
        for (int i = 0; i < g.levels; i++) SAY("  level %d: %016lx", i, (unsigned long)g.entry[i]);
        return 0;
    }
    return 1;
}

/* The kernel refuses GPU access above the most this mapping was created with. */
static int allow_gpu(uint8_t *m, size_t len) {
    const uint64_t end = (uint64_t)m + len;
    uint64_t span[2], at = (uint64_t)m;
    uint16_t prot, max;
    intptr_t e = kernel_get_vmem_entry(getpid(), (intptr_t)m);
    for (int n = 0; at < end; n++) {
        if (!e || n > 64 || kernel_copyout(e + ENTRY_NEXT_START, span, 16) || kernel_copyout(e + ENTRY_PROT, &prot, 2) ||
            kernel_copyout(e + ENTRY_MAX, &max, 2)) { SAY("mapping record not readable"); return -1; }
        if (!n && !quiet) SAY("mapping record: protection %x, most allowed %x", prot, max);
        if (span[0] != at || span[1] <= at || (prot & ~GPU_R) != PROT_READ || !(max & PROT_READ) || max > 0xff) {
            SAY("record %d not as expected, left alone", n);
            return -1;
        }
        if (!(max & GPU_R)) {
            max |= GPU_R;
            if (kernel_copyin(&max, e + ENTRY_MAX, 2)) { SAY("could not raise it"); return -1; }
        }
        at = span[1];
        if (at < end && kernel_copyout(e + 0x08, &e, 8)) return -1;
    }
    int rc = sceKernelMprotect(m, len, PROT_READ | GPU_R);
    if (!quiet || rc) SAY("GPU access asked for again: answer %08x, protection now %x", rc, prot_of(m));
    return rc;
}

/* want_x: the code segment, which must not be read, or else a read-only one. */
__attribute__((unused)) static uint8_t *load_segment(const char *path, uint32_t key, int want_x, size_t *len) {
    struct sce_self_header h;
    Elf64_Ehdr e;
    Elf64_Phdr p;
    int i, fd = open(path, O_RDONLY);
    if (fd < 0) { SAY("open: errno %d", errno); return NULL; }
    if (pread(fd, &h, sizeof(h), 0) != sizeof(h) || h.magic != SELF_PROSPERO_MAGIC || h.key_type != key) {
        SAY("header not as expected"); close(fd); return NULL;
    }
    off_t at = sizeof(h) + h.segment_count * sizeof(struct sce_self_segment_header);
    if (pread(fd, &e, sizeof(e), at) != sizeof(e)) { close(fd); return NULL; }
    for (i = 0; i < e.e_phnum; i++) {
        if (pread(fd, &p, sizeof(p), at + sizeof(e) + i * sizeof(p)) != sizeof(p)) { close(fd); return NULL; }
        if (p.p_type == PT_LOAD && p.p_filesz >= 0x1000 && p.p_filesz <= COPY_LEN &&
            (want_x ? (p.p_flags & PF_X) != 0 : p.p_flags == PF_R)) break;
    }
    if (i == e.e_phnum) { SAY("no such segment"); close(fd); return NULL; }
    *len = p.p_filesz;
    SAY("segment %d, flags %x, %lx bytes: map", i, (unsigned)p.p_flags, (unsigned long)*len);
    uint8_t *m = map_self_segment(fd, &p, i);
    close(fd);
    if (m == MAP_FAILED) { SAY("refused, errno %d", errno); return NULL; }
    SAY("page in");
    if (mlock(m, *len)) { SAY("page in refused, errno %d", errno); munmap(m, *len); return NULL; }
    return m;
}

static int game_process(void) {
    int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PROC, 0}, found = 0;
    size_t n = 0;
    uint8_t *buf;
    if (sysctl(mib, 4, NULL, &n, NULL, 0) || !(buf = malloc(n += 0x4000))) return -1;
    if (sysctl(mib, 4, buf, &n, NULL, 0)) { free(buf); return -1; }
    for (uint8_t *p = buf; p + 460 < buf + n; ) {
        int size = *(int *)(void *)p;
        if (size <= 0) break;
        found |= !strcmp((char *)p + 447, "eboot.bin");
        p += size;
    }
    free(buf);
    return found;
}

#define COPY_PATH "/data/selfprobe-right.sprx"

__attribute__((unused)) static int copy_out(const char *from) {
    static uint8_t a[0x10000], b[0x10000];
    struct stat st;
    int in = open(from, O_RDONLY), out = -1, ok = 0;
    if (in >= 0 && !fstat(in, &st) && st.st_size > 0 && st.st_size <= (off_t)sizeof(a) &&
        read(in, a, sizeof(a)) == st.st_size &&
        (out = open(COPY_PATH, O_RDWR | O_CREAT | O_TRUNC, 0600)) >= 0)
        ok = write(out, a, st.st_size) == st.st_size && !fsync(out) &&
             pread(out, b, sizeof(b), 0) == st.st_size && !memcmp(a, b, st.st_size);
    int e = errno;
    if (out >= 0) close(out);
    if (in >= 0) close(in);
    if (!ok) { SAY("copy failed, errno %d", e); unlink(COPY_PATH); return -1; }
    SAY("copied %lu bytes to " COPY_PATH, (unsigned long)st.st_size);
    return 0;
}

/* Ask for GPU access to pages that are already loaded, then check. */
static int gpu_admit(const char *what, uint8_t *m, size_t len) {
    if (allow_gpu(m, len)) return 0;
    if (gpu_sees(what, m, len)) return 1;
    SAY("%s: take the access away and give it back", what);
    if (sceKernelMprotect(m, len, PROT_READ) || allow_gpu(m, len)) return 0;
    return gpu_sees(what, m, len);
}

static int (*agc_suspend)(void);
static int (*agc_submit)(submission_t *);
static uint8_t *gpu_mem, *plain;

static int64_t gpu_phys = -1;

static int gpu_start(void) {
    void *map = NULL;
    uint64_t state = 0;
    SAY("STEP 1 graphics libraries and memory");
    deadline(10);
    void *agc = dlopen("libSceAgc.sprx", RTLD_LAZY), *drv = dlopen("libSceAgcDriver.sprx", RTLD_LAZY);
    deadline(0);
    if (!agc || !drv) { SAY("STOP libraries not loaded"); return -1; }
    int (*ainit)(void *, uint32_t) = (int (*)(void *, uint32_t))dlsym(agc, "sceAgcInit");
    agc_suspend = (int (*)(void))dlsym(agc, "sceAgcSuspendPoint");
    agc_submit = (int (*)(submission_t *))dlsym(drv, "sceAgcDriverSubmitDcb");
    if (!ainit || !agc_suspend || !agc_submit) { SAY("STOP functions missing"); return -1; }
    if (sceKernelAllocateDirectMemory(0, sceKernelGetDirectMemorySize(), GPU_BYTES, 0x4000, 12, &gpu_phys) ||
        sceKernelMapDirectMemory(&map, GPU_BYTES, 0x33, 0, gpu_phys, 0x4000)) { SAY("STOP no memory"); return -1; }
    gpu_mem = map;
    memset(gpu_mem, 0, GPU_BYTES);
    deadline(10);
    int rc = ainit(&state, sizeof(state));
    deadline(0);
    SAY("init: %08x", rc);
    if (rc) { SAY("STOP"); return -1; }

    SAY("STEP 2 ordinary page with GPU access, as a control");
    plain = mmap(NULL, COPY_LEN, PROT_READ | PROT_WRITE | GPU_R, MAP_PRIVATE | MAP_ANON, -1, 0);
    if (plain == MAP_FAILED) { SAY("STOP refused, errno %d", errno); return -1; }
    for (uint32_t i = 0; i < COPY_LEN; i++) plain[i] = src_byte(i);
    mlock(plain, COPY_LEN);
    flush(plain, COPY_LEN);
    if (find_gpu_tables()) { SAY("STOP GPU tables not found"); return -1; }
    if (!gpu_sees("own memory", gpu_mem, GPU_BYTES) || !gpu_sees("control page", plain, COPY_LEN)) {
        SAY("STOP the table check does not work here");
        return -1;
    }
    return 0;
}

/* 0: both copies right, 1: finished but wrong, -1: refused or unfinished.
   want_b NULL: the right bytes are not known. */
static int gpu_round(const uint8_t *a, const uint8_t *want_a, const uint8_t *b, const uint8_t *want_b, uint32_t len_b) {
    uint8_t *m = gpu_mem;
    uint32_t bad_a = 0, bad_b = 0;
    size_t words = layout_prepare(m, (uint64_t)m, (uint64_t)a, (uint64_t)b);
    ((uint32_t *)(void *)(m + OFF_CMD))[WORD_LEN_B] = len_b;
    flush(m, GPU_BYTES);
    submission_t s = {m + OFF_CMD, (uint32_t)words, 0, {0}};
    deadline(10);
    int rc = agc_submit(&s), rs = rc ? 0 : agc_suspend();
    deadline(0);
    if (!quiet || rc) SAY("submit: %08x suspend: %08x", rc, rs);
    if (rc) return -1;
    int ta = wait_mark(m, OFF_MARK_A, MARK_A, 3000), tb = wait_mark(m, OFF_MARK_B, MARK_B, 3000);
    flush(m, GPU_BYTES);
    for (uint32_t i = 0; i < COPY_LEN; i++) {
        bad_a += m[OFF_DST_A + i] != want_a[i];
        bad_b += i < len_b ? want_b && m[OFF_DST_B + i] != want_b[i] : m[OFF_DST_B + i] != FILL;
    }
    uint32_t stray = layout_stray(m);
    if (quiet && ta >= 0 && tb >= 0 && !bad_a && !bad_b && !stray) return 0;
    SAY("first copy:  finished %s, wrong bytes %u of %u", ta < 0 ? "NO" : "yes", bad_a, COPY_LEN);
    SAY("second copy: finished %s, %s %u of %u", tb < 0 ? "NO" : "yes",
        want_b ? "wrong bytes" : "bytes not known yet, wrong after the end", bad_b, COPY_LEN);
    SAY("bytes changed elsewhere: %u", stray);
    return ta < 0 || tb < 0 ? -1 : bad_a || bad_b || stray;
}

#ifndef GPUSELF_NO_MAIN
int main(void) {
    static uint8_t want[COPY_LEN];
    static char prx[1024], eboot[1024], right[1100];
    signal(SIGPIPE, SIG_IGN);
    signal(SIGALRM, stalled);
    SAY("START GPU AFTER GAME fw %08x", kernel_get_fw_version());
    if ((kernel_get_fw_version() >> 16) != 0x1410) { SAY("STOP only checked on 14.10"); return 1; }
    if (find_game(prx, eboot, sizeof(prx)) || game_process() != 1) { SAY("STOP no PS5 game is running"); return 1; }
    snprintf(right, sizeof(right), "%.*s/sce_sys/about/right.sprx", (int)(strrchr(eboot, '/') - eboot), eboot);

    SAY("STEP A game open: copy the file, load it from the copy");
    if (copy_out(right)) { SAY("STOP"); return 1; }
    if (init() || !in_data(vnodepagerops_addr) || !in_data(selfpagerops_addr)) { SAY("STOP pager table"); return 1; }
    uint64_t authid = kernel_get_ucred_authid(-1);
    if (!authid || kernel_set_ucred_authid(-1, SHELLCORE_AUTHID)) { SAY("STOP authid"); return 1; }
    size_t len = 0, plen = 0;
    SAY("readable data");
    uint8_t *data = load_segment(COPY_PATH, 0x10000201, 0, &len), *locked = NULL;
    if (data) {
        SAY("protected code, not read");
        locked = load_segment(COPY_PATH, 0x10000201, 1, &plen);
    }
    int back = kernel_set_ucred_authid(-1, authid);
    unlink(COPY_PATH); /* the loaded pages stay */
    if (!data || !locked || back) { SAY("STOP not loaded (%d)", back); return 1; }
    memcpy(want, data, len);

    SAY("STEP B >>> CLOSE THE GAME NOW: PS button, Options on the game, Close Game <<<");
    int left = 300, gone = 0;
    while (left-- > 0 && gone < 3) { sleep(1); gone = game_process() == 0 ? gone + 1 : 0; }
    if (gone < 3) { SAY("STOP the game was not closed in 5 minutes"); return 1; }
    SAY("game closed, wait 20 seconds for the GPU to be free");
    sleep(20);
    if (game_process() != 0) { SAY("STOP a game is running again"); return 1; }
    if (!find_game(prx, eboot, sizeof(prx))) { SAY("STOP the game's files are still mounted"); return 1; }
    SAY("the game's files are unmounted");
    SAY("data after closing: %s", memcmp(want, data, len) ? "CHANGED" : "still right");
    if (memcmp(want, data, len)) { SAY("STOP"); return 1; }

    if (gpu_start()) return 1;
    SAY("STEP 3 GPU access to the data");
    if (!gpu_admit("game data", data, len)) { SAY("STOP nothing was sent to the GPU"); return 1; }
#ifdef PROBE_READ_LOCKED
    const int jobs = 1;
#else
    const int jobs = 3;
#endif
    for (int i = 1; i <= jobs; i++) {
        SAY("STEP 4 GPU job %d of %d", i, jobs);
        int rc = gpu_round(plain, plain, data, want, (uint32_t)len & ~3u);
        if (rc) { SAY("STOP job %d %s. Restart the PS5.", i, rc < 0 ? "did not finish" : "gave wrong bytes"); return 3; }
    }
    SAY("STEP 5 GPU access to the protected code, read by nobody");
    int sees = gpu_admit("protected code", locked, plen);
#ifdef PROBE_READ_LOCKED
    if (!sees) { SAY("STOP not in the GPU's map, nothing was read"); return 1; }
    const uint32_t part[2] = {64, (uint32_t)plen & ~3u};
    for (int i = 0; i < 2; i++) {
        SAY("STEP 6 GPU READS %u BYTES OF PROTECTED CODE", part[i]);
        int rc = gpu_round(plain, plain, locked, NULL, part[i]);
        if (rc < 0) { SAY("STOP the read did not finish. Restart the PS5."); return 3; }
        const uint8_t *g = gpu_mem + OFF_DST_B;
        uint32_t fill = 0, zero = 0;
        for (uint32_t k = 0; k < part[i]; k++) { fill += g[k] == FILL; zero += g[k] == 0; }
        SAY("untouched %u, zero %u, of %u bytes", fill, zero, part[i]);
        for (uint32_t k = 0; k < part[i]; k += 32) {
            printf("CODE %04x ", k);
            for (uint32_t j = k; j < k + 32 && j < part[i]; j++) printf("%02x", g[j]);
            printf("\n");
        }
        fflush(stdout);
        usleep(500000);
        if (rc) { SAY("STOP the control copy or the end of the copy is wrong"); return 3; }
    }
#endif
    SAY("STEP 7 unload");
    munmap(locked, plen);
    munmap(data, len);
#ifdef PROBE_READ_LOCKED
    SAY("END the GPU copied the protected segment");
#else
    SAY("END GPU jobs after closing the game WORK, protected code %s", sees ? "is in the GPU's map" : "is NOT in the GPU's map");
#endif
    return 0;
}
#endif
