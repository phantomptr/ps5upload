/* Only for the rustup (prebuilt) standard library, which is built to unwind: its panic
 * personality and backtrace printer name these. The library is built with panic = "abort", so no
 * unwind ever starts and the personality is never called; a backtrace (RUST_BACKTRACE, never set
 * on the console) finds no modules. The build-std variant needs none of this.
 * SPDX-License-Identifier: GPL-3.0-or-later */
#include <stddef.h>
#include <stdint.h>

struct _Unwind_Context;
typedef uintptr_t uw;

int dl_iterate_phdr(int (*cb)(void *, size_t, void *), void *data) {
    (void)cb;
    (void)data;
    return 0;
}
uw _Unwind_GetCFA(struct _Unwind_Context *c) { (void)c; return 0; }
void *_Unwind_FindEnclosingFunction(void *pc) { (void)pc; return 0; }
uw _Unwind_GetTextRelBase(struct _Unwind_Context *c) { (void)c; return 0; }
uw _Unwind_GetDataRelBase(struct _Unwind_Context *c) { (void)c; return 0; }
void *_Unwind_GetLanguageSpecificData(struct _Unwind_Context *c) { (void)c; return 0; }
uw _Unwind_GetIPInfo(struct _Unwind_Context *c, int *before) { (void)c; *before = 0; return 0; }
uw _Unwind_GetRegionStart(struct _Unwind_Context *c) { (void)c; return 0; }
void _Unwind_SetGR(struct _Unwind_Context *c, int i, uw v) { (void)c; (void)i; (void)v; }
void _Unwind_SetIP(struct _Unwind_Context *c, uw v) { (void)c; (void)v; }
