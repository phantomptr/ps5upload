/* tn0: a kernel tun for the tailnet node (see tn0.h). */
#include "tn0.h"

#include <arpa/inet.h>
#include <errno.h>
#include <net/if.h>
#include <netinet/in.h>
#include <netinet/in_var.h>
#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/sockio.h>
#include <sys/syscall.h>
#include <unistd.h>

#include <ps5/kernel.h>

#include "fw_spoof.h"
#include "kernel_rw_lock.h"

/* tn0_stub.S: 4 KiB copied into the kernel (code, then the data block). */
extern const uint8_t tn0_stub[], tn0_stub_end[];
#define STUB_LEN 0x1000
/* The stub's data block (tn0_stub.S, +0x800). */
#define D(o) (0x800 + (o))
enum {
    D_IFP = 0x00, D_ORIG = 0x08, D_MFREEM = 0x10, D_DROPS = 0x30, D_MAGIC = 0x38, D_COUNT = 0x40,
    D_COPYIN = 0x58, D_COPYOUT = 0x60, D_SLEEP = 0x68, D_WAKEUP = 0x70, D_SYSMAGIC = 0x78,
};
#define TN0_MAGIC 0x324e5435304e54ULL   /* "TN05TN2": an installed stub */
#define SYS_MAGIC 0x74306e5f72656164ULL /* "daer_n0t": tn_sys's request magic */
#define SYS_TN0 241                     /* ffclock_getcounter: ENOSYS on the PS5 */
#define HV_DOWN 0xcafedead00001337ULL   /* Byepervisor-Reborn's mark (break_hv.c) */
#define IF_NAME "lo1"
#define IF_MTU 1280                     /* the tailnet's (TN_MTU) */

/* One firmware's kernel: offsets from the start of kernel .text unless noted. */
typedef struct {
    unsigned fw;                /* kernel version >> 16 */
    uint64_t kdata;             /* kernel data, from .text */
    uint64_t hv_mark;           /* Byepervisor-Reborn's data cave + 0x440 (past kdata: data, not .text) */
    uint64_t ifindex_table;     /* V_ifindex_table, from kdata: 8-byte ifnet pointers by index */
    uint64_t native_sv;         /* the Native SELF sysentvec, from kdata (sv_table +8, 0x30 a slot) */
    uint64_t thunk_out;         /* if_output CFI thunk of ifdead_output: retargeted to the stub */
    uint64_t ifdead_output;
    uint64_t thunk_looutput;    /* lo1's own if_output */
    uint64_t thunk_sys;         /* syscall 241's thunk: retargeted to the stub's tn_sys */
    uint64_t ffclock_getcounter;
    uint64_t m_freem, copyin, copyout, sleep, wakeup;
    uint64_t cave, cave_len;    /* the int3 run the stub goes in, checked whole before use */
    /* struct ifnet */
    uint32_t if_xname, if_flags, if_capenable, if_hwassist, if_output;
} kernel_t;

/* FW 13.20, console-verified 2026-12-02. The cave starts at 0x130000, not at the int3 run's start
 * (0x90): something else zeroes bytes at 0x9f838, 0x121eab and 0x21af3a. */
static const kernel_t K1320 = {
    .fw = 0x1320, .kdata = 0x1a4b000, .hv_mark = 0x2d29000 + 0x440, .ifindex_table = 0x1adc038, .native_sv = 0x428b8,
    .thunk_out = 0x26edd0, .ifdead_output = 0xb4c0a0, .thunk_looutput = 0x26edc8, .thunk_sys = 0x261cc0,
    .ffclock_getcounter = 0x726fc0, .m_freem = 0x429560, .copyin = 0x259240, .copyout = 0x259190, .sleep = 0xbf9690,
    .wakeup = 0xbf9d40, .cave = 0x130000, .cave_len = 0x81000,
    .if_xname = 0x60, .if_flags = 0x78, .if_capenable = 0x84, .if_hwassist = 0xc0, .if_output = 0x488,
};

static const kernel_t *g_k;
static uint64_t g_kt;          /* kernel .text base (KASLR) */
static uint64_t g_ifp;         /* lo1's ifnet while up */
static uint64_t g_out_q, g_sys_q; /* the thunks' original qwords */
static int g_up, g_raw = -1;
static uint32_t g_addr;

const char *tn0_code(int e) {
    switch (e) {
    case TN0_E_FW: return "fw";
    case TN0_E_HV: return "hv";
    case TN0_E_KERNEL: return "kernel";
    case TN0_E_SYS: return "sys";
    default: return "";
    }
}

/* Kernel R/W through the SDK, each call inside the payload's shared kernel-R/W lock. */
static uint64_t kr64(uint64_t a) {
    pthread_mutex_lock(&kernel_rw_lock);
    uint64_t v = kernel_getlong(a);
    pthread_mutex_unlock(&kernel_rw_lock);
    return v;
}
static void kw64(uint64_t a, uint64_t v) {
    pthread_mutex_lock(&kernel_rw_lock);
    kernel_setlong(a, v);
    pthread_mutex_unlock(&kernel_rw_lock);
}
static void kread(uint64_t a, void *buf, size_t n) {
    pthread_mutex_lock(&kernel_rw_lock);
    kernel_copyout(a, buf, n);
    pthread_mutex_unlock(&kernel_rw_lock);
}
static void kwrite(uint64_t a, const void *buf, size_t n) {
    pthread_mutex_lock(&kernel_rw_lock);
    kernel_copyin(buf, a, n);
    pthread_mutex_unlock(&kernel_rw_lock);
}

/* A thunk qword `q` at .text+off: a jmp rel32 to .text+target? */
static int thunk_is(uint64_t q, uint64_t off, uint64_t target) {
    int32_t rel;
    memcpy(&rel, (uint8_t *)&q + 1, 4);
    return (q & 0xff) == 0xe9 && off + 5 + (int64_t)rel == target;
}
/* `q` with its jmp retargeted to .text+target (the 3 bytes after it kept). */
static uint64_t thunk_to(uint64_t q, uint64_t off, uint64_t target) {
    int32_t rel = (int32_t)(target - (off + 5));
    memcpy((uint8_t *)&q + 1, &rel, 4);
    return q;
}

int tn0_check(void) {
    unsigned fw = fw_safe_kernel_version() >> 16;
    if (fw != K1320.fw) return TN0_E_FW;
    g_k = &K1320;
    g_kt = KERNEL_ADDRESS_TEXT_BASE;
    if (!g_kt) return TN0_E_KERNEL;
    /* Kernel data only: .text is execute-only while the hypervisor stands, and reading it panics. */
    return kr64(g_kt + g_k->hv_mark) == HV_DOWN ? TN0_OK : TN0_E_HV;
}

static int ifreq_ioctl(int s, unsigned long req, struct ifreq *r) {
    memset(r, 0, sizeof *r);
    snprintf(r->ifr_name, sizeof r->ifr_name, "%s", IF_NAME);
    return ioctl(s, req, r);
}

static void destroy_if(void) {
    int s = socket(AF_INET, SOCK_DGRAM, 0);
    struct ifreq r;
    if (s < 0) return;
    if (ifreq_ioctl(s, SIOCIFDESTROY, &r) < 0 && errno != ENXIO)
        fprintf(stderr, "[tn0] destroy %s: errno %d\n", IF_NAME, errno);
    close(s);
}

/* Undo a stub at the cave: lo1 back to looutput, both thunks to their own targets, the cave back
 * to int3, lo1 destroyed. `ifp` 0 when unknown (a left-over install: the stub's d_ifp). */
static void uninstall(uint64_t ifp) {
    const kernel_t *k = g_k;
    uint64_t kt = g_kt, cave = kt + k->cave;
    if (!ifp) ifp = kr64(cave + D(D_IFP));
    if (ifp && kr64(ifp + k->if_output) == kt + k->thunk_out) kw64(ifp + k->if_output, kt + k->thunk_looutput);
    uint64_t q = kr64(kt + k->thunk_out);
    if (thunk_is(q, k->thunk_out, k->cave)) kw64(kt + k->thunk_out, thunk_to(q, k->thunk_out, k->ifdead_output));
    q = kr64(kt + k->thunk_sys);
    if (thunk_is(q, k->thunk_sys, k->cave + 0x400))
        kw64(kt + k->thunk_sys, thunk_to(q, k->thunk_sys, k->ffclock_getcounter));
    usleep(300000); /* a CPU still inside the stub leaves it */
    static uint8_t pg[4096];
    memset(pg, 0xcc, sizeof pg);
    kwrite(cave, pg, STUB_LEN);
    destroy_if();
}

int tn0_up(void) {
    if (g_up) return TN0_OK;
    int e = tn0_check();
    if (e) return e;
    const kernel_t *k = g_k;
    uint64_t kt = g_kt, cave = kt + k->cave, kd = kt + k->kdata;

    /* A payload that died with tn0 up left it installed: remove it first. */
    if (kr64(cave + D(D_MAGIC)) == TN0_MAGIC) {
        fprintf(stderr, "[tn0] removing a left-over install\n");
        uninstall(0);
    }
    /* Exactly the kernel this was written for, untouched by anything else. */
    g_out_q = kr64(kt + k->thunk_out);
    g_sys_q = kr64(kt + k->thunk_sys);
    if (!thunk_is(g_out_q, k->thunk_out, k->ifdead_output) || !thunk_is(g_sys_q, k->thunk_sys, k->ffclock_getcounter)) {
        fprintf(stderr, "[tn0] thunks already patched (%#llx %#llx)\n", (unsigned long long)g_out_q,
                (unsigned long long)g_sys_q);
        return TN0_E_KERNEL;
    }
    uint64_t svt = kr64(kd + k->native_sv + 8);
    if (!svt || kr64(svt + SYS_TN0 * 0x30 + 8) != kt + k->thunk_sys) {
        fprintf(stderr, "[tn0] syscall %d is not ffclock_getcounter\n", SYS_TN0);
        return TN0_E_KERNEL;
    }
    static uint8_t pg[4096];
    for (uint64_t a = 0; a < k->cave_len; a += sizeof pg) {
        kread(cave + a, pg, sizeof pg);
        for (size_t i = 0; i < sizeof pg; i++)
            if (pg[i] != 0xcc) {
                fprintf(stderr, "[tn0] kernel cave in use at .text+%#llx\n", (unsigned long long)(k->cave + a + i));
                return TN0_E_KERNEL;
            }
    }

    /* lo1, made to route rather than loop: no IFF_LOOPBACK (so its /10 becomes a network route, not
     * a host route), checksums in software, the tailnet's MTU. */
    int s = socket(AF_INET, SOCK_DGRAM, 0);
    struct ifreq r;
    if (s < 0) return TN0_E_SYS;
    if (ifreq_ioctl(s, SIOCIFCREATE, &r) < 0) {
        fprintf(stderr, "[tn0] create %s: errno %d\n", IF_NAME, errno);
        close(s);
        return errno == EEXIST ? TN0_E_KERNEL : TN0_E_SYS; /* someone else's lo1: never ours to change */
    }
    unsigned idx = if_nametoindex(IF_NAME);
    uint64_t tbl = kr64(kd + k->ifindex_table), ifp = idx && tbl ? kr64(tbl + 8ull * idx) : 0;
    char xname[17] = {0};
    if (ifp) kread(ifp + k->if_xname, xname, 16);
    if (!ifp || strcmp(xname, IF_NAME) || kr64(ifp + k->if_output) != kt + k->thunk_looutput) {
        fprintf(stderr, "[tn0] %s is not as expected\n", IF_NAME);
        close(s);
        destroy_if();
        return TN0_E_KERNEL;
    }
    uint32_t flags;
    kread(ifp + k->if_flags, &flags, 4);
    flags &= ~(uint32_t)IFF_LOOPBACK;
    kwrite(ifp + k->if_flags, &flags, 4);
    kw64(ifp + k->if_hwassist, 0);
    uint32_t zero = 0;
    kwrite(ifp + k->if_capenable, &zero, 4);
    ifreq_ioctl(s, SIOCSIFMTU, &r);
    r.ifr_mtu = IF_MTU;
    int mtu_ok = ioctl(s, SIOCSIFMTU, &r) == 0;
    close(s);
    g_raw = socket(AF_INET, SOCK_RAW, IPPROTO_RAW);
    int on = 1;
    /* Not implied by IPPROTO_RAW on the PS5 (FreeBSD): without it the kernel adds its own header. */
    if (!mtu_ok || g_raw < 0 || setsockopt(g_raw, IPPROTO_IP, IP_HDRINCL, &on, sizeof on) < 0) {
        fprintf(stderr, "[tn0] %s setup failed: errno %d\n", IF_NAME, errno);
        if (g_raw >= 0) close(g_raw);
        g_raw = -1;
        destroy_if();
        return TN0_E_SYS;
    }

    /* The stub, its data block filled in; then the syscall, then if_output (nothing reaches the
     * stub's tn_output before lo1 points at its thunk). */
    static uint8_t blob[STUB_LEN];
    memcpy(blob, tn0_stub, STUB_LEN);
#define SET(off, v) do { uint64_t v_ = (v); memcpy(blob + D(off), &v_, 8); } while (0)
    SET(D_IFP, ifp);
    SET(D_ORIG, kt + k->ifdead_output);
    SET(D_MFREEM, kt + k->m_freem);
    SET(D_COPYIN, kt + k->copyin);
    SET(D_COPYOUT, kt + k->copyout);
    SET(D_SLEEP, kt + k->sleep);
    SET(D_WAKEUP, kt + k->wakeup);
    SET(D_SYSMAGIC, SYS_MAGIC);
    SET(D_MAGIC, TN0_MAGIC);
#undef SET
    kwrite(cave, blob, STUB_LEN);
    kw64(kt + k->thunk_sys, thunk_to(g_sys_q, k->thunk_sys, k->cave + 0x400));
    kw64(kt + k->thunk_out, thunk_to(g_out_q, k->thunk_out, k->cave));
    kw64(ifp + k->if_output, kt + k->thunk_out);
    g_ifp = ifp;
    g_addr = 0;
    g_up = 1;
    fprintf(stderr, "[tn0] up: %s, stub at .text+%#llx\n", IF_NAME, (unsigned long long)k->cave);
    return TN0_OK;
}

static int addr_ioctl(unsigned long req, uint32_t addr) {
    struct in_aliasreq ar;
    memset(&ar, 0, sizeof ar);
    snprintf(ar.ifra_name, sizeof ar.ifra_name, "%s", IF_NAME);
    struct sockaddr_in *a = (struct sockaddr_in *)&ar.ifra_addr, *m = (struct sockaddr_in *)&ar.ifra_mask;
    a->sin_len = m->sin_len = sizeof *a;
    a->sin_family = m->sin_family = AF_INET;
    a->sin_addr.s_addr = htonl(addr);
    m->sin_addr.s_addr = htonl(0xffc00000u); /* 100.64.0.0/10 */
    int s = socket(AF_INET, SOCK_DGRAM, 0);
    if (s < 0) return -1;
    int r = ioctl(s, req, &ar);
    close(s);
    return r;
}

int tn0_set_addr(uint32_t addr) {
    if (!g_up) return -1;
    if (addr == g_addr) return 0;
    if (g_addr && addr_ioctl(SIOCDIFADDR, g_addr) < 0) fprintf(stderr, "[tn0] remove address: errno %d\n", errno);
    g_addr = 0;
    if (addr && addr_ioctl(SIOCAIFADDR, addr) < 0) {
        fprintf(stderr, "[tn0] set address: errno %d\n", errno);
        return -1;
    }
    g_addr = addr;
    return 0;
}

long tn0_read(uint8_t *buf, uint32_t cap, uint32_t timeout_us) {
    struct {
        uint64_t buf;
        uint32_t len, timeout_us;
        uint64_t magic;
    } req = {(uint64_t)(uintptr_t)buf, cap, timeout_us, SYS_MAGIC};
    /* The SDK's syscall() hands back the raw return register: an error is its errno value, not -1.
     * tn_sys returns only 0, EFAULT (14) or ENOSYS (78), and its byte counts are 0 or whole records
     * (a multiple of 4, at least 4 + 20): those never collide. */
    long n = syscall(SYS_TN0, &req);
    if (n == 0) return 0;
    if (n < 24 || n % 4 || n > (long)cap) return -1;
    return n;
}

int tn0_inject(const uint8_t *pkt, size_t len) {
    if (g_raw < 0 || len < 20) return -1;
    struct sockaddr_in d;
    memset(&d, 0, sizeof d);
    d.sin_len = sizeof d;
    d.sin_family = AF_INET;
    memcpy(&d.sin_addr, pkt + 16, 4); /* our own address: lo0 loops it into IP input */
    return sendto(g_raw, pkt, len, 0, (struct sockaddr *)&d, sizeof d) == (ssize_t)len ? 0 : -1;
}

void tn0_counters(uint64_t *queued, uint64_t *dropped) {
    *queued = *dropped = 0;
    if (!g_up) return;
    uint64_t cave = g_kt + g_k->cave;
    *queued = kr64(cave + D(D_COUNT));
    *dropped = kr64(cave + D(D_DROPS));
}

void tn0_down(void) {
    if (!g_up) return;
    g_up = 0;
    if (g_raw >= 0) close(g_raw);
    g_raw = -1;
    uninstall(g_ifp);
    g_ifp = 0;
    g_addr = 0;
    fprintf(stderr, "[tn0] down\n");
}

int tn0_is_up(void) { return g_up; }
