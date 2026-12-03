/* tn0: the kernel half of the tailnet's kernel tun (tn0.c). Not run in the payload: tn0.c copies
 * these 4 KiB (code, then a data block it fills in) into an unused int3 run of kernel .text, which
 * Byepervisor-Reborn left writable, and points two Clang CFI jump-table thunks at it. Position
 * independent; the only addresses it uses are the data block's.
 *
 * +0x000 tn_output: reached through the if_output thunk of ifdead_output, retargeted here. For any
 *        ifnet but d_ifp it tail-jumps to the thunk's original target. For d_ifp (lo1): an IPv4
 *        packet is copied (whole mbuf chain) into the ring, under a spinlock with interrupts off,
 *        then freed; a sleeping reader is woken. Anything else is counted in d_drops and freed.
 * +0x400 tn_sys: reached through the thunk of syscall 241 (ffclock_getcounter, which only returns
 *        ENOSYS), retargeted here. syscall(241, &req), req = {u64 buf; u32 len; u32 timeout_us;
 *        u64 magic}. A wrong magic returns ENOSYS, as before. Otherwise drain the ring into buf as
 *        records [u32 len][packet], each padded to 4 bytes; with nothing queued and timeout_us > 0,
 *        sleep once (tn_output wakes it) and drain again. td_retval[0] = bytes written. Errors:
 *        EFAULT (bad req or buf) and ENOSYS only.
 * +0x800 data block (tn0.c fills it before copying), +0x1000 ring: 256 slots of 2048 bytes,
 *        [u32 unused][u32 len][packet, up to 2040].
 *
 * One consumer (tn_sys: tn0.c reads from one thread) moves d_tail without the lock; producers
 * serialize on d_lock and touch only d_head and the slot at d_head, never one in [d_tail, d_head).
 * Offsets are FW 13.20's (tn0.c): m_next 0, m_data 0x10, m_len 0x18, m_pkthdr.len 0x30,
 * td_retval[0] 0x408. Console-verified 2026-12-02. */
.intel_syntax noprefix
.section .rodata.tn0_stub, "a"
.balign 16
.set NSLOTS,   256
.set SLOT_SH,  11
.set SLOT_MAX, 2040
.set TD_RETVAL, 0x408
.set ENOSYS,   78

.globl tn0_stub
tn0_stub:
tn_output:                               /* rdi = ifp, rsi = m, rdx = dst sockaddr, rcx = route */
    cmp     rdi, qword ptr [rip + d_ifp]
    jne     .Lpass
    push    rbp
    mov     rbp, rsp
    push    rbx
    push    r12
    push    r13
    push    r14
    push    r15
    sub     rsp, 8
    mov     rbx, rsi                     /* m */
    movzx   eax, byte ptr [rdx + 1]      /* dst->sa_family */
    cmp     eax, 2                       /* AF_INET */
    jne     .Ldrop
    mov     r12d, dword ptr [rsi + 0x30] /* m_pkthdr.len */
    test    r12d, r12d
    jle     .Ldrop
    cmp     r12d, SLOT_MAX
    ja      .Ldrop
    pushfq
    cli
.Lspin:
    mov     eax, 1
    xchg    eax, dword ptr [rip + d_lock]
    test    eax, eax
    jz      .Lgot
    pause
    jmp     .Lspin
.Lgot:
    mov     rax, qword ptr [rip + d_head]
    mov     rcx, rax
    sub     rcx, qword ptr [rip + d_tail]
    cmp     rcx, NSLOTS
    jae     .Lfull
    mov     r13, rax
    and     r13, NSLOTS - 1
    shl     r13, SLOT_SH
    lea     r14, [rip + ring]
    add     r14, r13                     /* slot */
    mov     dword ptr [r14 + 4], r12d
    lea     rdi, [r14 + 8]
    mov     r15, rbx
.Lcopy:
    test    r15, r15
    jz      .Lcdone
    test    r12d, r12d
    jz      .Lcdone
    movsxd  rcx, dword ptr [r15 + 0x18]  /* m_len */
    test    rcx, rcx
    jle     .Lnext
    cmp     ecx, r12d
    jbe     1f
    mov     ecx, r12d
1:  sub     r12d, ecx
    mov     rsi, qword ptr [r15 + 0x10]  /* m_data */
    rep     movsb
.Lnext:
    mov     r15, qword ptr [r15]         /* m_next */
    jmp     .Lcopy
.Lcdone:
    sub     dword ptr [r14 + 4], r12d    /* chain shorter than pkthdr.len: keep what was copied */
    inc     qword ptr [rip + d_count]
    inc     qword ptr [rip + d_head]
    jmp     .Lunlock
.Lfull:
    inc     qword ptr [rip + d_drops]
.Lunlock:
    mov     dword ptr [rip + d_lock], 0
    popfq
    mov     rdi, rbx
    call    qword ptr [rip + d_mfreem]
    mfence
    cmp     dword ptr [rip + d_waiting], 0
    je      .Lret0
    lea     rdi, [rip + d_head]
    call    qword ptr [rip + d_wakeup]
    jmp     .Lret0
.Ldrop:
    inc     qword ptr [rip + d_drops]
    mov     rdi, rbx
    call    qword ptr [rip + d_mfreem]
.Lret0:
    xor     eax, eax
    add     rsp, 8
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbx
    pop     rbp
    ret
.Lpass:
    jmp     qword ptr [rip + d_orig]

.org 0x400
tn_sys:                                  /* rdi = td, rsi = uap */
    push    rbp
    mov     rbp, rsp
    push    rbx
    push    r12
    push    r13
    push    r14
    push    r15
    sub     rsp, 0x38                    /* [rsp] 7th arg; [rsp+0x08] slept; [rsp+0x10..0x28) req */
    mov     r12, rdi                     /* td */
    mov     dword ptr [rsp + 8], 0
    mov     rdi, qword ptr [rsi]         /* uap[0]: user pointer to req */
    lea     rsi, [rsp + 0x10]
    mov     edx, 24
    call    qword ptr [rip + d_copyin]   /* copyin(uaddr, kaddr, len) */
    test    eax, eax
    jnz     .Sret
    mov     rax, qword ptr [rsp + 0x20]
    cmp     rax, qword ptr [rip + d_sysmagic]
    jne     .Senosys
    mov     r13, qword ptr [rsp + 0x10]  /* user buffer */
    mov     r14d, dword ptr [rsp + 0x18] /* its length */
    xor     r15d, r15d                   /* bytes written */
.Sdrain:
    mov     rbx, qword ptr [rip + d_tail]
.Sloop:
    cmp     rbx, qword ptr [rip + d_head]
    je      .Sdone
    mov     rcx, rbx
    and     rcx, NSLOTS - 1
    shl     rcx, SLOT_SH
    lea     rdi, [rip + ring]
    add     rdi, rcx
    add     rdi, 4                       /* [u32 len][data] */
    mov     edx, dword ptr [rdi]
    add     edx, 4                       /* bytes to copy */
    lea     eax, [rdx + 3]
    and     eax, -4                      /* record size in the user buffer */
    mov     ecx, r14d
    sub     ecx, r15d
    cmp     eax, ecx
    ja      .Sdone                       /* no room: leave it for the next call */
    mov     dword ptr [rsp + 0x28], eax
    lea     rsi, [r13 + r15]
    call    qword ptr [rip + d_copyout]  /* copyout(kaddr, uaddr, len) */
    test    eax, eax
    jnz     .Sret
    add     r15d, dword ptr [rsp + 0x28]
    inc     rbx
    mov     qword ptr [rip + d_tail], rbx
    jmp     .Sloop
.Sdone:
    test    r15d, r15d
    jnz     .Sok
    cmp     dword ptr [rsp + 0x1c], 0    /* timeout_us */
    je      .Sok
    cmp     dword ptr [rsp + 8], 0       /* sleep at most once per call */
    jne     .Sok
    mov     dword ptr [rsp + 8], 1
    mov     dword ptr [rip + d_waiting], 1
    mfence
    mov     rax, qword ptr [rip + d_head]
    cmp     rax, qword ptr [rip + d_tail]
    jne     .Swoke
    lea     rdi, [rip + d_head]          /* ident */
    xor     esi, esi                     /* lock */
    mov     edx, 0x105c                  /* priority, as nanosleep (no PCATCH) */
    lea     rcx, [rip + d_wmesg]
    mov     r8d, dword ptr [rsp + 0x1c]
    imul    r8, r8, 4295                 /* microseconds -> sbintime */
    xor     r9d, r9d                     /* precision */
    mov     qword ptr [rsp], 0           /* flags: relative */
    call    qword ptr [rip + d_sleep]
.Swoke:
    mov     dword ptr [rip + d_waiting], 0
    jmp     .Sdrain
.Sok:
    mov     qword ptr [r12 + TD_RETVAL], r15
    xor     eax, eax
    jmp     .Sret
.Senosys:
    mov     eax, ENOSYS
.Sret:
    add     rsp, 0x38
    pop     r15
    pop     r14
    pop     r13
    pop     r12
    pop     rbx
    pop     rbp
    ret

/* The data block: tn0.c's TN0_D_* offsets. */
.org 0x800
d_ifp:      .quad 0      /* +0x00 lo1's ifnet */
d_orig:     .quad 0      /* +0x08 the if_output thunk's original target (ifdead_output) */
d_mfreem:   .quad 0      /* +0x10 m_freem */
d_lock:     .long 0, 0   /* +0x18 */
d_head:     .quad 0      /* +0x20 */
d_tail:     .quad 0      /* +0x28 */
d_drops:    .quad 0      /* +0x30 */
d_magic:    .quad 0      /* +0x38 TN0_MAGIC: marks an installed stub */
d_count:    .quad 0      /* +0x40 packets queued */
            .quad 0, 0   /* +0x48 unused */
d_copyin:   .quad 0      /* +0x58 */
d_copyout:  .quad 0      /* +0x60 */
d_sleep:    .quad 0      /* +0x68 _sleep */
d_wakeup:   .quad 0      /* +0x70 */
d_sysmagic: .quad 0      /* +0x78 the request magic tn_sys wants */
d_waiting:  .long 0, 0   /* +0x80 a reader is (about to be) asleep */
d_wmesg:    .asciz "tn0rd" /* +0x88 */
.org 0x1000
ring:
.globl tn0_stub_end
tn0_stub_end:
