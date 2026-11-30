#!/usr/bin/env python3
"""Checks each symbol an ELF imports against what the app has at run time on the console:
libkernel's exports (the SDK's libkernel.so stub, taken from the firmware) or the app's own
clean-room libc.prx (apps/play/tooling/native/runtime/api-surface.txt, by NID).

  ps5/preflight.py <probe.elf> [<the Rust staticlib, to mark which imports are its own>]

Prints one line per import: where it resolves, and MISSING for any that resolves nowhere.
Exit status 1 if anything is missing. Runs on the computer only.
SPDX-License-Identifier: GPL-3.0-or-later
"""
import hashlib
import os
import struct
import subprocess
import sys

SDK = os.environ.get("PS5_PAYLOAD_SDK", "/opt/ps5-payload-sdk")
NM = os.environ.get("LLVM_NM", "llvm-nm")
HERE = os.path.dirname(os.path.abspath(__file__))
SURFACE = os.path.join(HERE, "..", "..", "..", "tooling", "native", "runtime", "api-surface.txt")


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
    elf = sys.argv[1]
    lib_undef = set()
    if len(sys.argv) > 2:
        lib_undef = {l.split()[-1] for l in nm(["-u", sys.argv[2]]) if l.strip() and ":" not in l}
    imports = sorted({l.split()[-1] for l in nm(["-D", "--undefined-only", elf]) if l.strip()})
    kernel = defined(os.path.join(SDK, "target/lib/libkernel.so"))
    surface = set()
    with open(SURFACE) as f:
        for line in f:
            if line.strip() and not line.startswith("#"):
                surface.add(line.split("|")[0])
    missing = 0
    for s in imports:
        where = []
        if s in kernel:
            where.append("libkernel")
        if nid(s) in surface:
            where.append("libc.prx")
        if not where:
            missing += 1
        mark = "rust" if s in lib_undef else "    "
        print(f"{mark} {s:<28} {nid(s)}  {' '.join(where) if where else 'MISSING'}")
    print(f"{len(imports)} imports, {missing} missing")
    return 1 if missing else 0


if __name__ == "__main__":
    sys.exit(main())
