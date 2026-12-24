# sdk-crt

The startup code (`crt/`) of [ps5-payload-sdk](https://github.com/ps5-payload-dev/sdk) v0.43
(identical in v0.44; v0.45 only adds the kernel offsets for FW 14.00 and 14.10, v0.50 those for 14.20 and 14.22 plus debug-mode helpers; both re-vendored here),
GPLv3 (see `LICENSE`), built by `payload/sdk-crt.mk` and linked into the helper, the installer
daemon and the patched elfldr in place of the SDK's own `crt1.o`.

Our changes, all in `ps5upload.patch`:

1. **A failed search does not stop the payload.** `__kernel_init` no longer returns `-ENOSYS` when
   the DMAP base or the IOMMU softc search (added upstream in 4b86c73a) comes up empty. That return
   stopped every payload before `main()` on FW 5.50, where 5.x builds (SDK v0.42, without the
   searches) ran. Only two fallbacks use those values, and both refuse without them: the IOMMU write
   helpers and the physical-address path of `kernel_proc_copyin`/`kernel_proc_copyout` (a guard added
   in `kernel_procio.c`).
2. **The IOMMU softc is looked for on first use, not at every start** (`kernel_iommu.c`). The search
   walks the kernel's data segment and reads behind everything there that looks like a pointer. Only
   the qaflags/secflags/targetid/utokflags setters need the answer, and the helper calls none.
3. **One kernel read or write at a time** (`kernel.c`, `krw_take`/`krw_give`). Each complete
   `kernel_copyin`/`kernel_copyout`, and each look into the process cache, holds a small lock. A
   waiter takes it over only from a holder that is stuck (the same one for about 2 s). They all aim one shared pipe, and `dlopen()` reads the kernel from any thread.
4. **`mdbg_memop` always puts the credentials back** once it started to change them (`mdbg.c`).
5. **Taken early from the SDK's development version** (drop them at the next SDK release): the kernel
   offsets for FW 14.23, 14.40 and 14.42, and `kernel_proc_copyin`/`kernel_proc_copyout` ending at
   `len` (the last page's piece could run past it), and libraries closing without reading list entries
   already freed (`rtld.c`). With these the copy equals the SDK's master of 2026-12-23 (dfcd88c5) plus 1-4.

`scripts/update-ps5-sdk.sh` does this check on every SDK bump: it re-vendors `crt/` and
re-applies the patch when upstream changed it, and stops if the patch no longer applies.
By hand: copy the new release's `crt/*.{c,h,S}` here, re-apply `ps5upload.patch`, and check
that the exported symbols still match the SDK's `target/lib/crt1.o` (`llvm-nm`).
