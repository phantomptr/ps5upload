/* The vendored SDK startup code's kernel access (third_party/sdk-crt/kernel.c, kernel_iommu.c, mdbg.c),
 * run on the host against a pretend kernel: the system calls those files make are answered here the way
 * the console's kernel does (a master socket that aims a victim socket, which writes a pipe's buffer
 * descriptor, through which read and write then move data).
 *
 *   - the start-up reads a handful of values and never walks the data segment (the IOMMU search); the
 *     search runs on the first IOMMU write, once;
 *   - threads reading and writing at once never touch each other's address;
 *   - a take of the lock on top of a thread that will never give it back ends by itself, and of many
 *     threads that wait for such a one, one at a time goes on;
 *   - mdbg_memop puts the credentials back whichever step fails. */
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

/* From the vendored files (their headers clash with libc's). */
typedef struct {
    int (*sys_dynlib_dlsym)(int, const char *, void *);
    int *rwpipe, *rwpair;
    long kpipe_addr, kdata_base_addr;
    int *payloadout;
} args_t;
int __kernel_init(args_t *args);
int kernel_copyin(const void *u, unsigned long k, unsigned long n);
int kernel_copyout(unsigned long k, void *u, unsigned long n);
int kernel_set_secflags(unsigned int v);
int kernel_set_ucred_caps(int pid, const unsigned char caps[16]);
int kernel_get_ucred_caps(int pid, unsigned char caps[16]);
int kernel_set_ucred_authid(int pid, unsigned long v);
unsigned long kernel_get_ucred_authid(int pid);
int mdbg_copyout(int pid, unsigned long addr, void *buf, unsigned long len);
extern unsigned long KERNEL_ADDRESS_DMAP_BASE, KERNEL_ADDRESS_IOMMU_SOFTC;

static int failures;
static void check(int ok, const char *label) {
    printf("  %s %s\n", ok ? "PASS" : "FAIL", label);
    if (!ok) failures++;
}

/* The pretend kernel memory: one flat piece at a kernel address. FW 13.60's ALLPROC offset fits. */
#define KBASE 0xffffffff80000000ul
#define KSIZE 0x3400000ul
#define KPIPE (KBASE + 0x3300000ul)
#define HEAP (KBASE + 0x3200000ul)
#define ALLPROC (KBASE + 0x28C9E80ul)
#define PID 77
static uint8_t *K;
static uint8_t *at(unsigned long a, unsigned long n) {
    if (a < KBASE || a + n > KBASE + KSIZE) return NULL;
    return K + (a - KBASE);
}
static void put(unsigned long a, unsigned long v) { memcpy(at(a, 8), &v, 8); }

static unsigned long g_aim; /* where the victim socket writes */
static long g_reads;
static long g_sleeps; /* what a waiter asked for: how long that takes is the machine's business */
static int g_fail_write_at; /* the n-th SYS_write from now fails (0: none) */
static int g_race;       /* give other threads every chance to step in between two system calls */
static __thread int t_calls;
static __thread int t_raise; /* this thread is interrupted at its next pipe set-up */

long __crt_syscall(long no, ...) {
    long a[6];
    va_list ap;
    va_start(ap, no);
    for (int i = 0; i < 6; i++) a[i] = va_arg(ap, long);
    va_end(ap);
    if (g_race && ++t_calls % 7 == 0) sched_yield();
    switch ((int)no) {
    case 20: return PID;
    case 649: { /* dynlib_get_obj_member: the firmware */
        static uint32_t param[8] = {0, 0, 0, 0, 0, 0x13600000u};
        *(void **)(uintptr_t)a[2] = param;
        return 0;
    }
    case 105: /* setsockopt */
        if (t_raise) {
            t_raise = 0;
            raise(SIGUSR1);
        }
        if ((int)a[0] == 10) memcpy(&g_aim, (void *)(uintptr_t)a[3], 8);
        else {
            uint8_t *p = at(g_aim, 20);
            if (!p) return -1;
            memcpy(p, (void *)(uintptr_t)a[3], 20);
        }
        return 0;
    case 3:
    case 4: { /* read, write through the pipe: whatever its descriptor points at */
        unsigned long target;
        uint8_t *p;
        memcpy(&target, at(KPIPE + 16, 8), 8);
        p = at(target, (unsigned long)a[2]);
        if (no == 4 && g_fail_write_at && --g_fail_write_at == 0) return -1;
        if (!p) return -1;
        if (no == 3) memcpy((void *)(uintptr_t)a[1], p, (size_t)a[2]);
        else memcpy(p, (void *)(uintptr_t)a[1], (size_t)a[2]);
        if (no == 3) __atomic_add_fetch(&g_reads, 1, __ATOMIC_RELAXED);
        return a[2];
    }
    case 240: {
        struct timespec ts = {0, 1000000};
        __atomic_add_fetch(&g_sleeps, 1, __ATOMIC_RELAXED);
        return nanosleep(&ts, NULL);
    }
    case 573: return -1; /* mdbg_call */
    case 477: return (long)(intptr_t)malloc((size_t)a[1]);
    case 73: free((void *)(uintptr_t)a[0]); return 0;
    default: return -1;
    }
}
void nid_encode(const char *name, char *nid) { snprintf(nid, 12, "%.11s", name); }

#define PROC (HEAP + 0x1000)
#define UCRED (HEAP + 0x2000)
#define VMSPACE (HEAP + 0x3000)
#define PML4 (HEAP + 0x10000)
#define CR3 0x10000ul

static void build_kernel(void) {
    /* this process, then pid 0's lookups end on it too (pid 0 means "me") */
    put(ALLPROC, PROC);
    *(uint32_t *)(void *)at(PROC + 0xBC, 4) = PID;
    put(PROC + 0x40, UCRED);
    put(PROC + 0x200, VMSPACE);
    put(VMSPACE + 0x2e8 + 0x20, PML4);
    put(VMSPACE + 0x2e8 + 0x28, CR3);
    put(UCRED + 0x58, 0x4800000000000006ul);
    memset(at(UCRED + 0x60, 16), 0x5a, 16);
    /* its module list: libkernel (1), with no symbols */
    unsigned long list = HEAP + 0x4000, obj = HEAP + 0x5000;
    put(PROC + 0x3e8, list);
    put(list, obj);
    put(obj + 0x28, 1);
    put(obj + 0x30, 0x800000000ul);
}

static int g_pipe[2] = {20, 21}, g_pair[2] = {10, 11};

/* ---- threads ---- */
#define SLOTS 8
static int g_bad, g_rounds = 5000;
static void *worker(void *arg) {
    int me = (int)(intptr_t)arg;
    unsigned long mine = HEAP + 0x20000 + (unsigned long)me * 0x1000;
    uint64_t v[16], back[16];
    for (int i = 0; i < g_rounds; i++) {
        for (int k = 0; k < 16; k++) v[k] = ((uint64_t)me << 56) | ((uint64_t)i << 8) | (uint64_t)k;
        if (kernel_copyin(v, mine, sizeof v) != 0 || kernel_copyout(mine, back, sizeof back) != 0 ||
            memcmp(v, back, sizeof v) != 0)
            __atomic_add_fetch(&g_bad, 1, __ATOMIC_RELAXED);
    }
    return NULL;
}

/* ---- the lock taken by somebody who never gives it back ---- */
static volatile sig_atomic_t g_in_handler_done;
static int g_handler_copies = 1; /* 0: the handler only ends its thread, the lock stays taken */
static uint64_t g_handler_val = 0x1122334455667788ull;
static void on_sig(int s) {
    (void)s;
    if (g_handler_copies && kernel_copyin(&g_handler_val, HEAP + 0x40000, 8) == 0) g_in_handler_done = 1;
    pthread_exit(NULL); /* the interrupted copy never goes on, as after a fatal signal */
}
static void *interrupted(void *arg) {
    uint64_t v = 0;
    (void)arg;
    t_raise = 1;
    (void)kernel_copyout(HEAP, &v, 8);
    return NULL;
}

int main(void) {
    args_t a = {NULL, g_pipe, g_pair, (long)KPIPE, (long)KBASE, NULL};
    int rc;
    printf("sdk_crt_kernel_selftest\n");
    K = calloc(1, KSIZE);
    if (!K) return 1;
    build_kernel();

    /* It ends in -1 here (no __error symbol in the pretend libkernel); everything before that ran. */
    rc = __kernel_init(&a);
    (void)rc;
    check(KERNEL_ADDRESS_DMAP_BASE == PML4 - CR3, "the start finds the direct map base");
    check(KERNEL_ADDRESS_IOMMU_SOFTC == 0, "the start does not look for the IOMMU softc");
    printf("  (%ld kernel reads at the start)\n", g_reads);
    check(g_reads < 100, "the start reads a handful of kernel values, not the data segment");
    g_reads = 0;
    check(kernel_set_secflags(1) != 0 && g_reads > 100000, "the first IOMMU write does the search (nothing to find here: refused)");

    pthread_t t[SLOTS];
    g_race = 1;
    for (int i = 0; i < SLOTS; i++) pthread_create(&t[i], NULL, worker, (void *)(intptr_t)(i + 1));
    for (int i = 0; i < SLOTS; i++) pthread_join(t[i], NULL);
    g_race = 0;
    printf("  (%d wrong copies)\n", g_bad);
    check(g_bad == 0, "eight threads copying at once: every byte where it belongs");

    /* mdbg: the call itself fails, then each of the writes before it. */
    {
        unsigned char caps[16], want[16];
        char b[8];
        memset(want, 0x5a, sizeof want);
        for (int k = 0; k <= 2; k++) {
            check(kernel_set_ucred_authid(PID, 0x3800000000000010ul) == 0, "set up");
            check(kernel_set_ucred_caps(PID, want) == 0, "set up");
            g_fail_write_at = k; /* 0: only mdbg_call fails; 1: the authid write; 2: the caps write */
            check(mdbg_copyout(PID, 0x1000, b, sizeof b) != 0, "a failed step is reported");
            g_fail_write_at = 0;
            check(kernel_get_ucred_caps(PID, caps) == 0 && memcmp(caps, want, 16) == 0, "the capabilities are back");
            check(kernel_get_ucred_authid(PID) == 0x3800000000000010ul, "the authid is back");
        }
    }

    /* A thread is interrupted for good inside a copy: the handler's own copy still ends. */
    {
        struct sigaction sa;
        memset(&sa, 0, sizeof sa);
        sa.sa_handler = on_sig;
        sigaction(SIGUSR1, &sa, NULL);
        g_sleeps = 0;
        pthread_t x;
        pthread_create(&x, NULL, interrupted, NULL);
        pthread_join(x, NULL);
        check(g_in_handler_done == 1, "a kernel write on top of an interrupted one goes through");
        /* Counted, not timed: on a busy Mac a sleep of 1 ms has taken more than 10. */
        printf("  (%ld sleeps of 1 ms before it went on)\n", g_sleeps);
        check(g_sleeps > 0 && g_sleeps <= 2000, "after about 2 s of waiting, not for ever");

        /* Nobody took it over this time: eight threads find it held by one that is gone. */
        g_handler_copies = 0;
        pthread_create(&x, NULL, interrupted, NULL);
        pthread_join(x, NULL);
        g_bad = 0;
        g_rounds = 2000;
        g_race = 1;
        for (int i = 0; i < SLOTS; i++) pthread_create(&t[i], NULL, worker, (void *)(intptr_t)(i + 1));
        for (int i = 0; i < SLOTS; i++) pthread_join(t[i], NULL);
        g_race = 0;
        printf("  (%d wrong copies)\n", g_bad);
        check(g_bad == 0, "eight threads behind one that is gone: still one at a time");
    }
    free(K);
    printf("sdk_crt_kernel_selftest: %s\n", failures ? "FAILED" : "ALL PASS");
    return failures ? 1 : 0;
}
