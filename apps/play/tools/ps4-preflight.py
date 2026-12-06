#!/usr/bin/env python3
"""The PS4 build's import check (tools/ps4-spike.sh runs it after linking), the PS4 side of
tools/preflight.py: each symbol the linked ELF imports must be exported by one of the system
modules it links, as OpenOrbis's import stubs (lib<name>.so in the toolchain's lib/, made from the
firmware's modules) list them. The app's libc is OpenOrbis's musl, linked in statically, so
nothing may come from a libc module at run time.

Also refused: an undefined weak symbol that no stub defines. The linker leaves it at 0 without an
error, and the app jumps to 0 when it calls it.

  tools/ps4-preflight.py <play.elf> <toolchain lib dir> <module> [<module> ...] [--rust <lib.a>]

<module>: a name as given to the linker (kernel, SceNet, ...). --rust marks the WebRTC library's
own imports in the listing. Prints the imports by module and the missing ones, ends with a
count; exit status 1 when anything is missing.
SPDX-License-Identifier: GPL-3.0-or-later
"""
import os
import shutil
import subprocess
import sys


def nm_tool():
    for name in (os.environ.get("LLVM_NM"), "llvm-nm-18", "llvm-nm", "/opt/homebrew/opt/llvm/bin/llvm-nm"):
        if name and shutil.which(name):
            return name
    sys.exit("ps4-preflight: no llvm-nm found (set LLVM_NM)")


NM = nm_tool()


def nm(args):
    r = subprocess.run([NM] + args, capture_output=True, text=True, check=False)
    return r.stdout.splitlines()


def main():
    args = sys.argv[1:]
    rust = None
    if "--rust" in args:
        i = args.index("--rust")
        rust = args[i + 1]
        del args[i:i + 2]
    if len(args) < 3:
        print(__doc__, file=sys.stderr)
        return 2
    elf, libdir, modules = args[0], args[1], args[2:]
    rust_undef = set()
    if rust:
        rust_undef = {l.split()[-1] for l in nm(["-u", rust]) if l.strip() and ":" not in l}
    undef = {}
    for l in nm(["-D", "--undefined-only", elf]):
        p = l.split()
        if len(p) >= 2:
            undef[p[-1]] = p[-2]  # U or w/v
    if not undef:
        print(f"ps4-preflight: no imports read from {elf}", file=sys.stderr)
        return 1
    where = {}
    for m in modules:
        so = os.path.join(libdir, f"lib{m}.so")
        if not os.path.isfile(so):
            print(f"ps4-preflight: no stub {so}", file=sys.stderr)
            return 1
        for l in nm(["-D", "--defined-only", so]):
            p = l.split()
            if p:
                where.setdefault(p[-1], m)
    missing = weak_missing = rust_n = 0
    by_module = {}
    for s in sorted(undef):
        m = where.get(s)
        mine = s in rust_undef
        rust_n += mine
        if m:
            by_module.setdefault(m, []).append(s)
            if mine:
                print(f"rust {s:<36} lib{m}")
            continue
        if undef[s] in ("w", "v"):
            weak_missing += 1
            print(f"{'rust' if mine else '    '} {s:<36} MISSING (weak: would be called at address 0)")
        else:
            missing += 1
            print(f"{'rust' if mine else '    '} {s:<36} MISSING")
    for m in modules:
        print(f"     lib{m}: {len(by_module.get(m, []))} imports")
    bad = missing + weak_missing
    print(f"ps4-preflight: {len(undef)} imports ({rust_n} of them the WebRTC library's), {bad} missing")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
