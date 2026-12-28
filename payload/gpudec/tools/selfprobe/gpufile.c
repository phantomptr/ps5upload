/* Decrypts the running game's smallest module completely: loads every segment
   from a copy while the game is open, waits for the game to be closed, has the
   GPU copy the segments out and prints the resulting ELF as hex, for
   gpufile_check.py. The CPU never reads a loaded segment. One run per boot.
   With PROBE_NO_GAME the segments are loaded after the game has been closed.
   The encrypted copy is then kept, and used when no game is open at the start,
   which tests the same after a restart. */
#define GPUSELF_NO_MAIN
#include "gpuself.c"

#define MAX_SEG 32
#ifndef MAX_ELF
#define MAX_ELF 0x40000
#endif
#define GAME_KEY 0x1000d201

static void hex(const char *tag, uint32_t at, const uint8_t *p, uint32_t n) {
    for (uint32_t k = 0; k < n; k += 32) {
        printf("%s %06x ", tag, at + k);
        for (uint32_t j = k; j < k + 32 && j < n; j++) printf("%02x", p[j]);
        printf("\n");
    }
    fflush(stdout);
}

static int wanted(const Elf64_Phdr *p) {
    return p->p_filesz && (p->p_type == PT_LOAD || p->p_type == PT_SCE_DYNLIBDATA ||
                           p->p_type == PT_SCE_RELRO || p->p_type == PT_SCE_COMMENT);
}

static int wait_closed(void) {
    static char prx[1024], eboot[1024];
    SAY("STEP B >>> CLOSE THE GAME NOW: PS button, Options on the game, Close Game <<<");
    int left = 300, gone = 0;
    while (left-- > 0 && gone < 3) { sleep(1); gone = game_process() == 0 ? gone + 1 : 0; }
    if (gone < 3) { SAY("STOP the game was not closed in 5 minutes"); return -1; }
    SAY("game closed, wait 20 seconds for the GPU to be free");
    sleep(20);
    if (game_process() != 0) { SAY("STOP a game is running again"); return -1; }
    if (!find_game(prx, eboot, sizeof(prx))) { SAY("STOP the game's files are still mounted"); return -1; }
    SAY("the game's files are unmounted");
    return 0;
}

#ifndef GPUFILE_NO_MAIN
int main(void) {
    static char prx[1024], eboot[1024];
    static uint8_t elf[MAX_ELF], info[0x40];
    static uint8_t *seg[MAX_SEG];
    struct sce_self_header h;
    Elf64_Ehdr e;
    Elf64_Phdr p[MAX_SEG];
    struct stat st;
    uint64_t size = 0;
    signal(SIGPIPE, SIG_IGN);
    signal(SIGALRM, stalled);
    SAY("START GPU FILE fw %08x", kernel_get_fw_version());
    if ((kernel_get_fw_version() >> 16) != 0x1410) { SAY("STOP only checked on 14.10"); return 1; }
#ifdef PROBE_NO_GAME
    int running = game_process();
    if (running < 0) { SAY("STOP process list"); return 1; }
    if (running) {
        if (find_game(prx, eboot, sizeof(prx))) { SAY("STOP no PS5 game found"); return 1; }
        SAY("STEP A game open, only copy: %s", prx);
        if (copy_out(prx)) { SAY("STOP"); return 1; }
        if (wait_closed()) return 1;
    } else if (access(COPY_PATH, R_OK)) {
        SAY("STOP no game is open and there is no earlier copy");
        return 1;
    } else SAY("STEP A no game open at the start, use the earlier copy");
    int fd = open(COPY_PATH, O_RDONLY);
    SAY("STEP C load with NO game open");
#else
    if (find_game(prx, eboot, sizeof(prx)) || game_process() != 1) { SAY("STOP no PS5 game is running"); return 1; }
    SAY("STEP A game open: %s", prx);
    if (copy_out(prx)) { SAY("STOP"); return 1; }
    int fd = open(COPY_PATH, O_RDONLY);
    unlink(COPY_PATH);
#endif
    if (fd < 0 || fstat(fd, &st)) { SAY("STOP open, errno %d", errno); return 1; }
    off_t at = sizeof(h);
    int fine = pread(fd, &h, sizeof(h), 0) == sizeof(h) && h.magic == SELF_PROSPERO_MAGIC && h.key_type == GAME_KEY;
    at += fine ? h.segment_count * sizeof(struct sce_self_segment_header) : 0;
    fine = fine && pread(fd, &e, sizeof(e), at) == sizeof(e) && !memcmp(e.e_ident, ELFMAG, 4) && e.e_phnum <= MAX_SEG;
    at += sizeof(e);
    fine = fine && pread(fd, p, e.e_phnum * sizeof(p[0]), at) == (ssize_t)(e.e_phnum * sizeof(p[0]));
    at = (at + (fine ? e.e_phnum * sizeof(p[0]) : 0) + 15) & ~15l;
    fine = fine && pread(fd, info, sizeof(info), at) == sizeof(info);
    if (!fine) { SAY("STOP headers not as expected, key %x", h.key_type); return 1; }
    for (int i = 0; i < e.e_phnum; i++) {
        if (p[i].p_offset > MAX_ELF || p[i].p_filesz > MAX_ELF - p[i].p_offset) { SAY("STOP segment %d is too big", i); return 1; }
        if (p[i].p_offset + p[i].p_filesz > size) size = p[i].p_offset + p[i].p_filesz;
    }
    memcpy(elf, &e, sizeof(e));
    memcpy(elf + sizeof(e), p, e.e_phnum * sizeof(p[0]));

    if (init() || !in_data(vnodepagerops_addr) || !in_data(selfpagerops_addr)) { SAY("STOP pager table"); return 1; }
    uint64_t authid = kernel_get_ucred_authid(-1);
    if (!authid || kernel_set_ucred_authid(-1, SHELLCORE_AUTHID)) { SAY("STOP authid"); return 1; }
    int bad = 0;
    for (int x = 0; x < 2 && !bad; x++) /* data first, code last */
        for (int i = 0; i < e.e_phnum && !bad; i++) {
            if (!wanted(&p[i]) || !!(p[i].p_flags & PF_X) != x) continue;
            SAY("segment %d, type %x flags %x, %lx bytes: map", i, (unsigned)p[i].p_type, (unsigned)p[i].p_flags,
                (unsigned long)p[i].p_filesz);
            seg[i] = map_self_segment(fd, &p[i], i);
            if (seg[i] == MAP_FAILED) { SAY("refused, errno %d", errno); seg[i] = NULL; bad = 1; break; }
            SAY("page in");
            if (mlock(seg[i], p[i].p_filesz)) { SAY("page in refused, errno %d", errno); bad = 1; }
        }
    int back = kernel_set_ucred_authid(-1, authid);
    for (int i = 0; i < e.e_phnum; i++) /* stored in the clear at the end of the file */
        if (p[i].p_type == PT_SCE_VERSION && p[i].p_filesz &&
            pread(fd, elf + p[i].p_offset, p[i].p_filesz, st.st_size - p[i].p_filesz) != (ssize_t)p[i].p_filesz) bad = 1;
    close(fd);
    if (bad || back) { SAY("STOP not loaded (%d %d). Nothing was sent to the GPU.", bad, back); return 1; }

#ifndef PROBE_NO_GAME
    if (wait_closed()) return 1;
#endif
    if (gpu_start()) return 1;

    SAY("STEP 3 GPU copies the segments");
    for (int i = 0; i < e.e_phnum; i++) {
        if (!seg[i]) continue;
        SAY("segment %d", i);
        if (!gpu_admit("segment", seg[i], p[i].p_filesz)) { SAY("STOP not in the GPU's map"); return 1; }
        for (uint64_t o = 0; o < p[i].p_filesz; o += COPY_LEN) {
            uint32_t n = p[i].p_filesz - o < COPY_LEN ? p[i].p_filesz - o : COPY_LEN;
            /* whole words; the mapping is made of whole pages */
            int rc = gpu_round(plain, plain, seg[i] + o, NULL, (n + 3) & ~3u);
            if (rc) { SAY("STOP the copy %s. Restart the PS5.", rc < 0 ? "did not finish" : "is wrong"); return 3; }
            memcpy(elf + p[i].p_offset + o, gpu_mem + OFF_DST_B, n);
        }
    }
    SAY("STEP 4 result, %lu bytes", (unsigned long)size);
    hex("INFO", 0, info, sizeof(info));
    hex("FILE", 0, elf, (uint32_t)size);
    sleep(1);
    for (int i = 0; i < e.e_phnum; i++) if (seg[i]) munmap(seg[i], p[i].p_filesz);
    SAY("END %lu bytes sent", (unsigned long)size);
    return 0;
}
#endif
