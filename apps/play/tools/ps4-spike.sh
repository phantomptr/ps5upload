#!/usr/bin/env bash
# PS5Upload Play - PS4 feasibility spike (docs/PS4_SPIKE.md): compiles the portable code
# (core, net, ui, app) plus libopus, BearSSL and qrcodegen for the PS4 (x86_64, Jaguar = btver2)
# with the OpenOrbis PS4 Toolchain, links an ELF with the minimal src/ps4 platform layer, and (stage
# `pkg`) makes an fself and an fPKG with OpenOrbis's tools.
#   tools/ps4-spike.sh compile   (clang-18 + lld-18; the play build image has both)
#   tools/ps4-spike.sh pkg       (x86_64 Linux: create-fself, create-gp4, PkgTool.Core)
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
content_id=IV0000-FAKE99262_00-PS5UPLOADPLAYPS4
title='PS5Upload Play (PS4 test)'
app_ver=00.01
paid=0x3800000000000011

if [[ $stage == pkg ]]; then
    set -e
    tb="$tc/bin/linux"
    pk="$out/pkg"
    assets="$root/build/assets" # from the PS5 build (make -C apps/play app): font, art, translations
    [[ -f $assets/font.bin ]] || { echo "build the PS5 app first (make -C apps/play app) for build/assets"; exit 2; }
    rm -rf "$pk" && mkdir -p "$pk/sce_sys/about" "$pk/sce_module" "$pk/assets/i18n"
    "$tb/create-fself" -in="$out/play.elf" -out="$out/play.oelf" --eboot "$pk/eboot.bin" --paid "$paid"
    # The toolchain samples' about/right.sprx and sce_module (libc.prx, libSceFios2.prx).
    cp "$tc/samples/graphics/sce_sys/about/right.sprx" "$pk/sce_sys/about/"
    cp "$tc/samples/graphics/sce_module/"*.prx "$pk/sce_module/"
    cp "$assets/icon0.png" "$pk/sce_sys/"
    cp "$assets/font.bin" "$assets/ui-bg.rgba" "$assets/logo.rgba" "$assets/music.pcm" "$pk/assets/"
    cp "$assets/i18n/"*.bin "$pk/assets/i18n/"
    cp "$root/../../client/src/data/supporters.json" "$pk/assets/"
    cd "$pk"
    sfo=sce_sys/param.sfo
    export DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1
    "$tb/PkgTool.Core" sfo_new $sfo
    "$tb/PkgTool.Core" sfo_setentry $sfo APP_TYPE --type Integer --maxsize 4 --value 1
    "$tb/PkgTool.Core" sfo_setentry $sfo APP_VER --type Utf8 --maxsize 8 --value "$app_ver"
    "$tb/PkgTool.Core" sfo_setentry $sfo ATTRIBUTE --type Integer --maxsize 4 --value 0
    "$tb/PkgTool.Core" sfo_setentry $sfo CATEGORY --type Utf8 --maxsize 4 --value 'gd'
    "$tb/PkgTool.Core" sfo_setentry $sfo CONTENT_ID --type Utf8 --maxsize 48 --value "$content_id"
    "$tb/PkgTool.Core" sfo_setentry $sfo DOWNLOAD_DATA_SIZE --type Integer --maxsize 4 --value 0
    "$tb/PkgTool.Core" sfo_setentry $sfo SYSTEM_VER --type Integer --maxsize 4 --value 0
    "$tb/PkgTool.Core" sfo_setentry $sfo TITLE --type Utf8 --maxsize 128 --value "$title"
    "$tb/PkgTool.Core" sfo_setentry $sfo TITLE_ID --type Utf8 --maxsize 12 --value "$title_id"
    "$tb/PkgTool.Core" sfo_setentry $sfo VERSION --type Utf8 --maxsize 8 --value "$app_ver"
    files=$(find eboot.bin sce_sys sce_module assets -type f | LC_ALL=C sort | tr '\n' ' ')
    "$tb/create-gp4" -out pkg.gp4 --content-id="$content_id" --files "$files"
    # create-gp4 writes a fixed folder tree (assets/{audio,fonts,images,misc,videos}): add i18n.
    sed 's|<dir targ_name="audio" />|<dir targ_name="audio" /><dir targ_name="i18n" />|' pkg.gp4 >pkg.gp4.new
    mv pkg.gp4.new pkg.gp4
    "$tb/PkgTool.Core" pkg_build pkg.gp4 "$out"
    ls -l "$out"/*.pkg
    exit 0
fi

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
        -fno-threadsafe-statics -fno-math-errno -DPLAY_PS4 '-DPLAY_VERSION="ps4-test-0.1"')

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

# The app: everything the PS5 build compiles except src/ps5/ (src/pad/ is shared), plus src/ps4/.
objs=()
for s in "$root"/src/core/*.cpp "$root"/src/net/*.cpp "$root"/src/ui/*.cpp "$root"/src/app/*.cpp "$root"/src/pad/*.cpp "$root"/src/ps4/*.cpp; do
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
# The sample Makefile's link line (OpenOrbis link.x, crt1.o, musl libc + libc++ and the
# libkernel/libSce* import stubs).
"$ld" -m elf_x86_64 -pie --script "$tc/link.x" --eh-frame-hdr --gc-sections -o "$out/play.elf" \
    "$tc/lib/crt1.o" "${objs[@]}" "$out/libopus.a" "$out/libbearssl.a" -L"$tc/lib" \
    -lc++ -lc++abi -lc -lkernel -lSceNet -lSceSysmodule -lSceUserService -lSceSystemService \
    -lSceVideoOut -lScePad -lSceVideodec2 -lSceAudioOut \
    >"$out/logs/link.log" 2>&1
rc=$?
cat "$out/logs/link.log"
[[ $rc == 0 ]] && ls -l "$out/play.elf"
exit $rc
