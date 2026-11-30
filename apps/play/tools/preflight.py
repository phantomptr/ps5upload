#!/usr/bin/env python3
"""The app's import check (build-in-container.sh runs it on every build): each symbol the linked
ELF imports must be something the console has for this app at run time:

  * libkernel's exports (the SDK's libkernel.so stub, taken from the firmware);
  * the app's own clean-room libc.prx (tooling/native/runtime/api-surface.txt, by NID);
  * a system module's export the app links a stub for (the SDK's libSce*.so, and the stubs the
    build makes itself, given as more arguments).

Nothing else: in particular not a symbol only the SDK's libc stubs (libc_stub_weak,
libSceLibcInternal) or the other libkernel variants name, since the app ships its own libc.prx in
place of the system's. A missing import makes the app fail to start on the console, which no
computer test would show.

  tools/preflight.py <app.elf> <sdk dir> <api-surface.txt> [<extra stub .so> ...] [--rust <lib.a>]
                     [--known <file>]

--known: imports already there before this check existed that resolve nowhere it can see
(tools/preflight-known.txt, one name per line, each with why). They are listed as KNOWN and do not
fail the build; anything new does.

Prints each import that is not libkernel's or libc.prx's with where it resolves, marks the Rust
library's own imports, and ends with a count. Exit status 1 when anything is missing.
SPDX-License-Identifier: GPL-3.0-or-later
"""
import glob
import hashlib
import os
import struct
import subprocess
import sys

NM = os.environ.get("LLVM_NM", "llvm-nm")
# Stubs that do not stand for a module the app has at run time.
NOT_THE_APPS = {"libc_stub_weak.so", "libSceLibcInternal.so", "libkernel_sys.so", "libkernel_web.so",
                "libkernel_stub_weak.so", "libmonosgen-2.0.so", "libkernel.so"}


def nid(sym):
    """The NID of a symbol name (the SDK's prospero-nid)."""
    charset = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+-"
    salt = b"\x51\x8d\x64\xa6\x35\xde\xd8\xc1\xe6\xb0\x39\xb1\xc3\xe5\x52\x30"
    d = bytearray(hashlib.sha1(sym.encode() + salt).digest())
    d[0:8] = struct.pack("<Q", struct.unpack(">Q", d[0:8])[0])
    d[8:16] = b"\x00" * 8
    out = []
    for i in range(0, 11, 3):
        abc = (d[i] << 16) | (d[i + 1] << 8) | d[i + 2]
        out += [charset[(abc >> s) & 0x3F] for s in (18, 12, 6, 0)]
    return "".join(out[:11])


def nm(args):
    r = subprocess.run([NM] + args, capture_output=True, text=True, check=False)
    return r.stdout.splitlines()


def defined(so):
    return {l.split()[-1] for l in nm(["-D", "--defined-only", so]) if l.strip()}


def main():
    args = sys.argv[1:]
    rust = None
    if "--rust" in args:
        i = args.index("--rust")
        rust = args[i + 1]
        del args[i:i + 2]
    known = set()
    if "--known" in args:
        i = args.index("--known")
        with open(args[i + 1]) as f:
            known = {l.split("#")[0].strip() for l in f if l.split("#")[0].strip()}
        del args[i:i + 2]
    if len(args) < 3:
        print(__doc__, file=sys.stderr)
        return 2
    elf, sdk, surface_path, extra = args[0], args[1], args[2], args[3:]
    lib_undef = set()
    if rust:
        lib_undef = {l.split()[-1] for l in nm(["-u", rust]) if l.strip() and ":" not in l}
    imports = sorted({l.split()[-1] for l in nm(["-D", "--undefined-only", elf]) if l.strip()})
    if not imports:
        print(f"preflight: no imports read from {elf} (is {NM} there?)", file=sys.stderr)
        return 1
    kernel = defined(os.path.join(sdk, "target/lib/libkernel.so"))
    modules = {}
    for so in sorted(glob.glob(os.path.join(sdk, "target/lib/*.so"))) + extra:
        if os.path.basename(so) in NOT_THE_APPS:
            continue
        for s in defined(so):
            modules.setdefault(s, os.path.basename(so))
    surface = set()
    with open(surface_path) as f:
        for line in f:
            if line.strip() and not line.startswith("#"):
                surface.add(line.split("|")[0])
    missing = 0
    rust_n = 0
    known_n = 0
    for s in imports:
        where = []
        if s in kernel:
            where.append("libkernel")
        if nid(s) in surface:
            where.append("libc.prx")
        if not where and s in modules:
            where.append(modules[s])
        mine = s in lib_undef
        rust_n += mine
        if not where and s in known:
            where.append("KNOWN (tools/preflight-known.txt)")
            known_n += 1
        elif not where:
            missing += 1
        if mine or not where:
            print(f"{'rust' if mine else '    '} {s:<36} {nid(s)}  {' '.join(where) if where else 'MISSING'}")
    print(f"preflight: {len(imports)} imports ({rust_n} of them the WebRTC library's), {missing} missing, "
          f"{known_n} known")
    return 1 if missing else 0


if __name__ == "__main__":
    sys.exit(main())
