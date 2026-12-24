/* kernel_proc_copyin/copyout's way through physical memory (third_party/sdk-crt/kernel_procio.c), on a
 * pretend machine: a process whose three pages lie apart in physical memory, behind real page tables.
 * A copy that starts inside a page and ends inside a later one moves exactly `len` bytes: the last
 * piece was cut to `len`, not to what was left of it, and ran past the end. */
#include <stdint.h>
#include <stdio.h>
#include <string.h>

int kernel_proc_copyin(int pid, const void *buf, unsigned long addr, unsigned long len);
int kernel_proc_copyout(int pid, unsigned long addr, void *buf, unsigned long len);

#define DMAP 0xffff800000000000ul
#define PROC 0xffffffff90000000ul
#define VMSPACE 0xffffffff90001000ul
#define VA 0x200000ul
unsigned long KERNEL_ADDRESS_DMAP_BASE = DMAP, KERNEL_OFFSET_VMSPACE_VM_PMAP = 0x2e8, KERNEL_OFFSET_PROC_P_VMSPACE = 0x200;

static uint8_t phys[16 * 4096];
static const unsigned long page_at[3] = {0x9000, 0x5000, 0xc000}; /* where VA's three pages are */

/* No debugger call here: the way through physical memory is the one under test. */
int mdbg_copyin(int pid, const void *buf, unsigned long addr, unsigned long len) {
    (void)pid, (void)buf, (void)addr, (void)len;
    return -1;
}
int mdbg_copyout(int pid, unsigned long addr, void *buf, unsigned long len) {
    (void)pid, (void)addr, (void)buf, (void)len;
    return -1;
}
unsigned long kernel_get_proc(int pid) { return pid == 77 ? PROC : 0; }

int kernel_copyout(unsigned long k, void *u, unsigned long n) {
    unsigned long v = 0;
    if (k >= DMAP && k + n <= DMAP + sizeof phys) return memcpy(u, phys + (k - DMAP), n), 0;
    if (k == PROC + 0x200) v = VMSPACE;
    else if (k == VMSPACE + 0x2e8 + 0x20) v = DMAP + 0x1000; /* the top table, as the kernel sees it */
    else if (k == VMSPACE + 0x2e8 + 0x28) v = 0x1000;        /* and where it is */
    else return -1;
    return memcpy(u, &v, n), 0;
}
int kernel_copyin(const void *u, unsigned long k, unsigned long n) {
    if (k < DMAP || k + n > DMAP + sizeof phys) return -1;
    return memcpy(phys + (k - DMAP), u, n), 0;
}

static void entry(unsigned long table, unsigned long index, unsigned long to) {
    unsigned long pte = to | 1;
    memcpy(phys + table + index * 8, &pte, 8);
}

int main(void) {
    enum { LEAD = 0x800, LEN = 0x1900, GUARD = 0x1000 }; /* from the middle of page 0 into page 2 */
    static uint8_t buf[LEN + GUARD], want[3 * 4096], got[3 * 4096];
    int bad = 0;
    entry(0x1000, 0, 0x2000);
    entry(0x2000, 0, 0x3000);
    entry(0x3000, (VA >> 21) & 511, 0x4000);
    for (int i = 0; i < 3; i++) entry(0x4000, i, page_at[i]);

    for (unsigned i = 0; i < sizeof want; i++) {
        want[i] = (uint8_t)(i * 7 + i / 251);
        phys[page_at[i / 4096] + i % 4096] = want[i];
    }
    memset(buf, 0xee, sizeof buf);
    if (kernel_proc_copyout(77, VA + LEAD, buf, LEN) != 0 || memcmp(buf, want + LEAD, LEN) != 0) bad++, puts("FAIL copyout");
    for (int i = LEN; i < LEN + GUARD; i++)
        if (buf[i] != 0xee) { bad++, printf("FAIL copyout wrote %d bytes past the end\n", i - LEN + 1); break; }

    memset(buf, 0x11, LEN);
    memset(buf + LEN, 0xee, GUARD);
    memset(want + LEAD, 0x11, LEN);
    if (kernel_proc_copyin(77, buf, VA + LEAD, LEN) != 0) bad++, puts("FAIL copyin");
    for (unsigned i = 0; i < sizeof got; i++) got[i] = phys[page_at[i / 4096] + i % 4096];
    if (memcmp(got, want, sizeof got) != 0) bad++, puts("FAIL copyin changed more, or less, than it was given");

    if (kernel_proc_copyout(77, VA + 3 * 4096 - 1, buf, 2) == 0) bad++, puts("FAIL a page that is not there");
    puts(bad ? "sdk_crt_procio selftest: FAILED" : "sdk_crt_procio selftest: ok");
    return bad != 0;
}
