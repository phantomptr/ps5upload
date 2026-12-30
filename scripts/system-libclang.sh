#!/bin/sh
# Prints the folder of the libclang that belongs to the system's own LLVM (Linux), or nothing when
# there is no such pair. The Makefile names it for bindgen (see LIBCLANG_PATH there), and takes
# that LLVM's own clang (<prefix>/bin/clang) with it.
#
# `clang --print-resource-dir` answers like /usr/lib/llvm-18/lib/clang/18; that version's
# libclang.so is in /usr/lib/llvm-18/lib (Debian and Ubuntu: the package libclang-dev). A `clang`
# first on PATH that is only a wrapper (the PS5 SDK's) still names the LLVM it runs.

dir="$(clang --print-resource-dir 2>/dev/null)" || exit 0
[ -n "$dir" ] || exit 0
prefix="${dir%/lib/clang/*}"
if [ -e "$prefix/lib/libclang.so" ] && [ -x "$prefix/bin/clang" ]; then
  printf '%s' "$prefix/lib"
fi
exit 0
