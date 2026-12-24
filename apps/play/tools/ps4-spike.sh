#!/usr/bin/env bash
# PS5Upload Play - PS4 feasibility spike (docs/PS4_SPIKE.md): compiles the portable code
# (core, net, ui, app) plus libopus, BearSSL and qrcodegen for the PS4 (x86_64, Jaguar = btver2)
# with the OpenOrbis PS4 Toolchain, links an ELF with the src/ps4 platform layer, and (stage `pkg`)
# makes the fself with the toolchain's create-fself and the PS4 package with our own writer.
#   tools/ps4-spike.sh compile   (clang-18 + lld-18; the play build image has both)
#   tools/ps4-spike.sh pkg       (on the host: macOS or x86_64 Linux, cargo)
# Needs OO_PS4_TOOLCHAIN (the unpacked release) and PS4_OUT (a scratch folder).
# Every source is compiled even when one fails; the results go to $PS4_OUT/results.txt.
# SPDX-License-Identifier: GPL-3.0-or-later
set -uo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
tc=${OO_PS4_TOOLCHAIN:?set OO_PS4_TOOLCHAIN}
out=${PS4_OUT:?set PS4_OUT}
stage=${1:-compile}
mkdir -p "$out/obj" "$out/logs" "$out/deps"

# A test build only: its own title id, beside the PS5 app (FAKE99261).
title_id=FAKE99262
content_id=UP9000-FAKE99262_00-PS5UPLOADPLAYPS4
title='PS5Upload Play PS4'
# APP_VER/VERSION: the PS4 field has two parts of two digits, ours three, and an update must be the
# higher one ("13.1.10" and "13.1.57" were both 13.01). The patch is the second part; every minor
# takes one of the first, ten to a major: 14.0.0 -> 14.00, 14.0.1 -> 14.01, 14.1.0 -> 15.00,
# 15.0.0 -> 24.00. The same rule as PS4Upload.
app_ver=$("$root/tools/ps4-version.sh" "$(tr -d '[:space:]' < "$root/../../VERSION")")
paid=0x3800000000000011

if [[ $stage == pkg ]]; then
    # Runs on the host, no container: create-fself (the toolchain's, for this OS) makes the
    # fake-signed eboot.bin; the param.sfo and the package are ours (engine crate ps5upload-fpkg,
    # bin ps4-app-pkg), and the package is read back file for file before it is kept.
    set -e
    out=$(cd "$out" && pwd)
    case "$(uname -s)-$(uname -m)" in
    Darwin-*) fself="$tc/bin/macos/create-fself-macos" ;; # x86_64; Rosetta on Apple Silicon
    Linux-x86_64) fself="$tc/bin/linux/create-fself" ;;
    *) echo "no create-fself for $(uname -s)-$(uname -m) in the toolchain"; exit 2 ;;
    esac
    pk="$out/pkg"
    assets="$root/build/assets" # from the PS5 build (make -C apps/play app): font, art, translations
    [[ -f $assets/font.bin ]] || { echo "build the PS5 app first (make -C apps/play app) for build/assets"; exit 2; }
    [[ -f $out/play.elf ]] || { echo "no $out/play.elf: run the compile stage first (make -C apps/play ps4-spike)"; exit 2; }
    rm -rf "$pk" && mkdir -p "$pk/sce_sys/about" "$pk/sce_module" "$pk/assets/i18n"
    # A relative input path: create-fself writes it into the output, so the bytes don't depend on
    # where the build ran.
    (cd "$out" && OO_PS4_TOOLCHAIN="$tc" "$fself" -in=play.elf -out=play.oelf --eboot "$pk/eboot.bin" --paid "$paid")
    # The toolchain samples' about/right.sprx and sce_module (libc.prx, libSceFios2.prx).
    cp "$tc/samples/graphics/sce_sys/about/right.sprx" "$pk/sce_sys/about/"
    cp "$tc/samples/graphics/sce_module/"*.prx "$pk/sce_module/"
    cp "$root/tools/ps4/icon0.png" "$pk/sce_sys/" # the app icon with a PS4 tag
    cp "$assets/font.bin" "$assets/ui-bg.rgba" "$assets/logo.rgba" "$assets/music.pcm" "$pk/assets/"
    cp "$assets/i18n/"*.bin "$pk/assets/i18n/"
    cp "$root/../../client/src/data/supporters.json" "$pk/assets/"
    pkg="$out/$content_id.pkg"
    rm -f "$pkg"
    cd "$root/../../engine"
    tool() { cargo run -q --locked -p ps5upload-fpkg --bin ps4-app-pkg -- "$@"; }
    tool sfo --out "$pk/sce_sys/param.sfo" --content-id "$content_id" --title "$title" --version "$app_ver"
    tool build --in "$pk" --out "$pkg"
    exit 0
fi

# The app's own version, as the PS5 build: the rooms hub refuses a Play that does not say one.
play_version=$(tr -d '[:space:]' < "$root/../../VERSION")

# ---- compile ----------------------------------------------------------------------------------
cc=${PS4_CC:-clang-18}
cxx=${PS4_CXX:-clang++-18}
ld=${PS4_LD:-ld.lld-18}
target=(--target=x86_64-pc-freebsd12-elf -march=btver2 -fPIC -funwind-tables
        -isysroot "$tc" -isystem "$tc/include"
        # musl headers: -std=c11/c++20 set __STRICT_ANSI__, which hides the POSIX/BSD names
        # (clock_gettime's ids, usleep, nanosleep for libc++'s threads) unless this is set.
        -D_DEFAULT_SOURCE)
cxx_inc=(-isystem "$tc/include/c++/v1")
# The PS5 build's flags, less -mavx2 -mfma (Jaguar has AVX and F16C only) and -Werror (warnings
# are counted instead).
common=(-O2 -Wall -Wextra -ffunction-sections -fdata-sections -fno-exceptions -fno-rtti
        -fno-threadsafe-statics -fno-math-errno -DPLAY_PS4 "-DPLAY_VERSION=\"$play_version\"")

results="$out/results.txt"
: >"$results"
compile() { # kind src obj flags...
    local kind=$1 src=$2 obj=$3
    shift 3
    local log="$out/logs/$(basename "$obj").log"
    if "$@" -c "$src" -o "$obj" >"$log" 2>&1; then
        local w
        w=$(grep -c 'warning:' "$log")
        echo "ok   $kind ${src#"$root"/} warnings=$w" >>"$results"
        return 0
    fi
    echo "FAIL $kind ${src#"$root"/} errors=$(grep -c 'error:' "$log")" >>"$results"
    return 1
}

# libopus (BSD), fixed point, the same release and hash as the PS5 build
opus_ver=1.5.2
opus_hash=65c1d2f78b9f2fb20082c38cbe47c951ad5839345876e46941612ee87f9a7ce1
opus_tgz="$out/deps/opus-$opus_ver.tar.gz"
opus_src="$out/deps/opus-$opus_ver"
if [[ ! -f $opus_tgz ]]; then
    wget -q "https://downloads.xiph.org/releases/opus/opus-$opus_ver.tar.gz" -O "$opus_tgz.download" &&
        mv "$opus_tgz.download" "$opus_tgz"
fi
printf '%s  %s\n' "$opus_hash" "$opus_tgz" | sha256sum --check --strict --quiet || exit 2
[[ -d $opus_src ]] || tar -xzf "$opus_tgz" -C "$out/deps"
opus_sources=$(make -s -C "$opus_src" -f - <<'MK'
include celt_sources.mk
include silk_sources.mk
include opus_sources.mk
all:
	@echo $(CELT_SOURCES) $(SILK_SOURCES) $(SILK_SOURCES_FIXED) $(OPUS_SOURCES)
MK
)
mkdir -p "$out/opus" "$out/bearssl"
opus_objs=()
for s in $opus_sources; do
    o="$out/opus/$(echo "$s" | tr / _).o"
    compile opus "$opus_src/$s" "$o" "$cc" "${target[@]}" -std=gnu11 -O2 -w -ffunction-sections -fdata-sections \
        -DOPUS_BUILD -DFIXED_POINT -DDISABLE_FLOAT_API -DVAR_ARRAYS -DPACKAGE_VERSION="\"$opus_ver\"" \
        -I"$opus_src/include" -I"$opus_src/celt" -I"$opus_src/silk" -I"$opus_src/silk/fixed" -I"$opus_src" &&
        opus_objs+=("$o")
done
rm -f "$out/libopus.a" && llvm-ar-18 rcs "$out/libopus.a" "${opus_objs[@]}"

# BearSSL (MIT): entropy and time come from the app, as on the PS5
bearssl="$root/../../third_party/bearssl"
br_objs=()
for s in "$bearssl"/src/*/*.c; do
    o="$out/bearssl/$(basename "$(dirname "$s")")_$(basename "${s%.c}").o"
    compile bearssl "$s" "$o" "$cc" "${target[@]}" -std=c11 -O2 -w -ffunction-sections -fdata-sections \
        -DBR_USE_URANDOM=0 -DBR_USE_GETENTROPY=0 -DBR_USE_UNIX_TIME=0 -DBR_RDRAND=0 \
        -I"$bearssl/inc" -I"$bearssl/src" && br_objs+=("$o")
done
rm -f "$out/libbearssl.a" && llvm-ar-18 rcs "$out/libbearssl.a" "${br_objs[@]}"

# The WebRTC library (rtc/, Rust: str0m), as the PS5 build makes it (tools/build-in-container.sh):
# x86_64-unknown-freebsd stands in for the console (OpenOrbis's libc.a is musl, but its threads,
# clocks, errno and sockets are libkernel's, which is FreeBSD's ABI, the ABI Rust's std expects
# here), std rebuilt with emulated TLS and immediate-abort panics, randomness from the app
# (prtc_platform_random). Only -C target-cpu differs: the PS4's Jaguar (btver2). Emulated TLS
# needs __emutls_get_address, which OpenOrbis does not have: src/ps4/emutls.c is the app's own.
# The import check below (tools/ps4-preflight.py) covers the library's imports with the app's.
rust_toolchain=${PLAY_RUST_TOOLCHAIN:-nightly-2026-11-29}
rtc_target="$out/rtc"
rtc_lib="$rtc_target/x86_64-unknown-freebsd/release/libps5rtc.a"
export CARGO_HOME="$out/cargo"
if [[ ! -d $CARGO_HOME/registry && -d $root/.deps/cargo/registry ]]; then
    mkdir -p "$CARGO_HOME" && cp -R "$root/.deps/cargo/registry" "$CARGO_HOME/" # the PS5 build's downloads
fi
if (cd "$root/rtc" && RUSTUP_TOOLCHAIN="$rust_toolchain" \
    RUSTFLAGS='-Z tls-model=emulated -Z unstable-options -C panic=immediate-abort -C target-cpu=btver2 --cfg getrandom_backend="custom"' \
    cargo build --locked -q --release --lib --target x86_64-unknown-freebsd \
    -Z build-std=std,panic_abort -Z panic-immediate-abort --target-dir "$rtc_target" \
    --config 'profile.release.panic="immediate-abort"' >"$out/logs/rtc.log" 2>&1); then
    echo "ok   rtc rtc/ (libps5rtc.a)" >>"$results"
else
    echo "FAIL rtc rtc/ (libps5rtc.a, see logs/rtc.log)" >>"$results"
fi

# The app: everything the PS5 build compiles except src/ps5/ (src/pad/ is shared), plus src/ps4/.
objs=()
for s in "$root"/src/core/*.cpp "$root"/src/net/*.cpp "$root"/src/ui/*.cpp "$root"/src/app/*.cpp "$root"/src/pad/*.cpp "$root"/src/voice/*.cpp "$root"/src/ps4/*.cpp; do
    kind=$(basename "$(dirname "$s")")
    o="$out/obj/${kind}_$(basename "${s%.cpp}").o"
    compile "$kind" "$s" "$o" "$cxx" "${target[@]}" "${cxx_inc[@]}" -std=c++20 "${common[@]}" \
        -I"$opus_src/include" -I"$bearssl/inc" -I"$root/rtc/include" && objs+=("$o")
done
for s in "$root"/third_party/qrcodegen/qrcodegen.c "$root"/src/net/tls_roots.c "$root"/src/ps4/*.c; do
    [[ -f $s ]] || continue
    o="$out/obj/c_$(basename "${s%.c}").o"
    compile c "$s" "$o" "$cc" "${target[@]}" -std=c11 -O2 -Wall -ffunction-sections -fdata-sections -DNDEBUG \
        -DPLAY_PS4 -I"$bearssl/inc" -I"$root/../../tailnet/src" -I"$root/rtc/include" && objs+=("$o")
done

echo "---- summary"
awk '{print $1, $2}' "$results" | sort | uniq -c
grep '^FAIL' "$results" || true

if grep -q '^FAIL' "$results"; then
    echo "not linking: some sources failed"
    exit 1
fi
# The system modules the app links (each one's libX.so import stub in the toolchain's lib/).
ps4_libs=(kernel SceNet SceSysmodule SceUserService SceSystemService SceVideoOut ScePad SceVideodec2 SceGnmDriver
          SceAudioOut SceAudioIn)
# The sample Makefile's link line (OpenOrbis link.x, crt1.o, musl libc + libc++ and the
# libkernel/libSce* import stubs).
"$ld" -m elf_x86_64 -pie --script "$tc/link.x" --eh-frame-hdr --gc-sections -o "$out/play.elf" \
    "$tc/lib/crt1.o" "${objs[@]}" "$out/libopus.a" "$out/libbearssl.a" "$rtc_lib" -L"$tc/lib" \
    -lc++ -lc++abi -lc "${ps4_libs[@]/#/-l}" \
    >"$out/logs/link.log" 2>&1
rc=$?
cat "$out/logs/link.log"
[[ $rc == 0 ]] || exit $rc
ls -l "$out/play.elf"
# Every import against the system modules it links (OpenOrbis's stubs, taken from the firmware),
# and no undefined weak symbol left at 0: a missing one stops the app at start or when called.
python3 "$root/tools/ps4-preflight.py" "$out/play.elf" "$tc/lib" "${ps4_libs[@]}" --rust "$rtc_lib"
