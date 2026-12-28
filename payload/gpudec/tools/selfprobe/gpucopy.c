/* Asks the GPU to copy 16 KiB between two parts of this process's own memory,
   and checks the result. Opens no game or system executable, writes no file
   and makes no kernel memory access. One submission, then exit: run it once per
   boot, with no game open. */
#include <dlfcn.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#include <ps5/kernel.h>
#include <ps5/klog.h>

#include "gpucopy_layout.h"

int64_t sceKernelGetDirectMemorySize(void);
int sceKernelAllocateDirectMemory(int64_t, int64_t, size_t, size_t, int, int64_t *);
int sceKernelMapDirectMemory(void **, size_t, int, int, int64_t, size_t);
int sceKernelMunmap(void *, size_t);
int sceKernelReleaseDirectMemory(int64_t, size_t);

typedef struct { void *words; uint32_t count; uint8_t flag, pad[3]; } submission_t;
_Static_assert(sizeof(submission_t) == 16, "submission descriptor");

static void say(const char *fmt, ...) {
    char b[300];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(b, sizeof(b), fmt, ap);
    va_end(ap);
    printf("PROBE %s\n", b);
    fflush(stdout);
    klog_printf("PROBE %s\n", b);
    usleep(150000);
}

/* The driver calls can block for good; leave rather than hang with them. */
static void stalled(int sig) {
    (void)sig;
#ifdef DEC_QUIET
    static const char m[] = "> STOP no answer. Restart the PS5.\n";
#else
    static const char m[] = "PROBE STOP the call above did not return. Restart the PS5.\n";
#endif
    write(STDOUT_FILENO, m, sizeof(m) - 1);
    _exit(3);
}

static void deadline(int seconds) {
    struct itimerval t = {{0, 0}, {seconds, 0}};
    setitimer(ITIMER_REAL, &t, NULL);
}

static void flush(const volatile uint8_t *p, size_t n) {
    for (size_t i = 0; i < n; i += 64) __asm__ volatile("clflush (%0)" ::"r"(p + i) : "memory");
    __asm__ volatile("mfence" ::: "memory");
}

static int wait_mark(volatile uint8_t *m, uint32_t off, uint32_t want, int ms) {
    for (int i = 0; i <= ms; i++) {
        flush(m + off, 4);
        if (*(volatile uint32_t *)(volatile void *)(m + off) == want) return i;
        usleep(1000);
    }
    return -1;
}

int main(void) {
    signal(SIGPIPE, SIG_IGN);
    signal(SIGALRM, stalled);
    say("START GPU COPY fw %08x", kernel_get_fw_version());

    say("STEP 1 load the graphics libraries");
    deadline(10);
    void *agc = dlopen("libSceAgc.sprx", RTLD_LAZY);
    void *drv = dlopen("libSceAgcDriver.sprx", RTLD_LAZY);
    deadline(0);
    if (!agc || !drv) { say("STOP libraries not loaded: agc %d driver %d", !!agc, !!drv); return 1; }
    int (*init)(void *, uint32_t) = (int (*)(void *, uint32_t))dlsym(agc, "sceAgcInit");
    int (*suspend)(void) = (int (*)(void))dlsym(agc, "sceAgcSuspendPoint");
    int (*submit)(submission_t *) = (int (*)(submission_t *))dlsym(drv, "sceAgcDriverSubmitDcb");
    say("functions: init %d suspend %d submit %d", !!init, !!suspend, !!submit);
    if (!init || !suspend || !submit) { say("STOP functions missing"); return 1; }

    say("STEP 2 allocate 1 MiB the GPU can see");
    int64_t phys = -1;
    void *map = NULL;
    int rc = sceKernelAllocateDirectMemory(0, sceKernelGetDirectMemorySize(), GPU_BYTES, 0x4000, 12, &phys);
    say("allocate: %08x offset %lx", rc, (unsigned long)phys);
    if (rc) { say("STOP no memory"); return 1; }
    rc = sceKernelMapDirectMemory(&map, GPU_BYTES, 0x33, 0, phys, 0x4000);
    say("map: %08x at %lx", rc, (unsigned long)map);
    if (rc || !map) { sceKernelReleaseDirectMemory(phys, GPU_BYTES); say("STOP not mapped"); return 1; }
    uint8_t *m = map;
    size_t words = layout_prepare(m, (uint64_t)map, 0, 0);
    flush(m, GPU_BYTES);

    int pending = 0, ok = 0;
    uint64_t state = 0;
    say("STEP 3 start the graphics library");
    deadline(10);
    rc = init(&state, sizeof(state));
    deadline(0);
    say("init: %08x", rc);
    if (rc) goto out;

    say("STEP 4 submit %d words: two 16 KiB copies", (int)words);
    submission_t s = {m + OFF_CMD, (uint32_t)words, 0, {0}};
    pending = 1;
    deadline(10);
    rc = submit(&s);
    int rs = rc ? 0 : suspend();
    deadline(0);
    say("submit: %08x suspend: %08x", rc, rs);
    if (rc) { pending = 0; goto out; }

    int ta = wait_mark(m, OFF_MARK_A, MARK_A, 3000);
    int tb = wait_mark(m, OFF_MARK_B, MARK_B, 3000);
    pending = ta < 0 || tb < 0;
    flush(m, GPU_BYTES);
    say("STEP 5 results");
    uint32_t bad_a = layout_bad(m, OFF_DST_A), bad_b = layout_bad(m, OFF_DST_B), stray = layout_stray(m);
    say("copy A (memory): finished %s, %d ms, wrong bytes %u of %u", ta < 0 ? "NO" : "yes", ta, bad_a, COPY_LEN);
    say("copy B (cache):  finished %s, %d ms, wrong bytes %u of %u", tb < 0 ? "NO" : "yes", tb, bad_b, COPY_LEN);
    say("bytes changed elsewhere: %u", stray);
    ok = !pending && !stray && (!bad_a || !bad_b);

out:
    /* Freeing memory the GPU may still be using could take the console down. */
    if (pending) { say("STOP the GPU did not finish. Restart the PS5."); return 3; }
    say("STEP 6 free the memory");
    sceKernelMunmap(map, GPU_BYTES);
    sceKernelReleaseDirectMemory(phys, GPU_BYTES);
    say("END GPU copy %s", ok ? "WORKS" : "did not work");
    return !ok;
}
