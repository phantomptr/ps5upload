#!/usr/bin/env bash
# Links the Rust static library with the app's own link line (apps/play/tools/build-in-container.sh)
# around tests/loop.c instead of the app, then reports what the result imports and whether it
# passes the app's raw-syscall check. Does not make an eboot, and nothing here runs on a console.
#
#   ps5/link-check.sh [std|build-std]
#     std        the rustup x86_64-unknown-freebsd standard library (native TLS)
#     build-std  std rebuilt from source on nightly with emulated TLS, as the app's C++ uses
#
# Needs: PS5_PAYLOAD_SDK (default /opt/ps5-payload-sdk), a clang that knows x86_64-sie-ps5
# (CLANG, default clang), ld.lld (through the SDK's prospero-lld), llvm-nm, llvm-objdump.
# SPDX-License-Identifier: GPL-3.0-or-later
set -euo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
play=$(cd -- "$here/../.." && pwd)
native="$play/tooling/native"
sdk=${PS5_PAYLOAD_SDK:-/opt/ps5-payload-sdk}
clang=${CLANG:-clang}
mode=${1:-std}
target_dir=${CARGO_TARGET_DIR:-$here/target}
out="$target_dir/ps5-$mode"
mkdir -p "$out"

case $mode in
std)
    (cd "$here" && cargo build -q --release --lib --target x86_64-unknown-freebsd)
    lib="$target_dir/x86_64-unknown-freebsd/release/libps5rtc.a"
    extra=("$out/unwind_stubs.o")
    # Its thread-locals are native ELF TLS: the app's layout has no PT_TLS header for them.
    ldscript="$here/ps5/ps5-pie-tls.ld"
    ;;
build-std)
    # Emulated TLS as the app's C++ (no PT_TLS needed); panics abort at once (no formatting,
    # unwinder, backtrace or stderr). The getrandom cfg is repeated: RUSTFLAGS replaces config's.
    (cd "$here" && RUSTFLAGS="-Z tls-model=emulated -Z unstable-options -C panic=immediate-abort --cfg getrandom_backend=\"custom\"" \
        cargo +nightly build -q --release --lib --target x86_64-unknown-freebsd \
        -Z build-std=std,panic_abort -Z panic-immediate-abort --target-dir "$target_dir/build-std" \
        --config 'profile.release.panic="immediate-abort"')
    lib="$target_dir/build-std/x86_64-unknown-freebsd/release/libps5rtc.a"
    extra=()
    ldscript="$native/ps5-pie.ld"
    ;;
*) echo "usage: $0 [std|build-std]" >&2; exit 2 ;;
esac

cc=("$clang" -target x86_64-sie-ps5 -fvisibility-nodllstorageclass=default -isysroot "$sdk"
    -isystem "$sdk/target/include/c++/v1" -isystem "$sdk/target/include"
    -fno-stack-protector -fno-plt -femulated-tls -O2 -ffunction-sections -fdata-sections)
"${cc[@]}" -std=c11 -I"$here/include" -c "$here/tests/loop.c" -o "$out/loop.o"
"${cc[@]}" -std=c11 -c "$here/ps5/unwind_stubs.c" -o "$out/unwind_stubs.o"
for s in app_crt app_cpp_runtime; do
    "${cc[@]}" -std=c++20 -fno-exceptions -fno-rtti -c "$native/$s.cpp" -o "$out/$s.o"
done
llvm-objcopy --redefine-sym _start=__sdk_crt_entry --redefine-sym __crt_start=__sdk_crt_start_impl \
    "$sdk/target/lib/crt1.o" "$out/crt1_kernel.o"
rm -f "$out/libps5_kernel_api.a"
llvm-ar rcs "$out/libps5_kernel_api.a" "$out/crt1_kernel.o"

# The C-only baseline first (what the probe needs without Rust), then with the library.
link() { # output extra-inputs...
    local o=$1
    shift
    "$sdk/bin/prospero-lld" -T "$ldscript" --eh-frame-hdr --gc-sections \
        --version-script "$native/app-symbols.map" -e _start -o "$o" \
        "$out/app_crt.o" "$out/app_cpp_runtime.o" "$@" \
        "$out/libps5_kernel_api.a" "$sdk/target/lib/libc.a" \
        --as-needed "$sdk/target/lib/libkernel.so" "$sdk"/target/lib/*.so
}
"${cc[@]}" -std=c11 -x c -c - -o "$out/empty.o" <<<'int main(void){return 0;}'
link "$out/baseline.elf" "$out/empty.o"
link "$out/probe.elf" "$out/loop.o" "$lib" ${extra[@]+"${extra[@]}"} 2>&1 | tee "$out/link.log"

nm_imports() { llvm-nm -D --undefined-only "$1" | awk '{print $2}' | sort -u; }
nm_imports "$out/baseline.elf" > "$out/imports-baseline.txt"
nm_imports "$out/probe.elf" > "$out/imports-probe.txt"
comm -13 "$out/imports-baseline.txt" "$out/imports-probe.txt" > "$out/imports-added.txt"
raw=$(llvm-objdump -d --no-show-raw-insn "$out/probe.elf" |
    awk '/^[0-9a-f]+ <.*>:$/ {fn=$2} /[[:space:]]syscall$/ {print fn}' | sort -u | tr '\n' ' ')
echo "== imports added by the library (beyond a C main): $(wc -l < "$out/imports-added.txt")"
cat "$out/imports-added.txt"
echo "== raw syscall instructions: ${raw:-none}"
echo "== TLS sections:"
llvm-readelf -S -l "$out/probe.elf" | grep -E '\.tdata|\.tbss|TLS' || echo "none"
echo "== sizes (text+data+bss):"
llvm-size "$out/baseline.elf" "$out/probe.elf"
