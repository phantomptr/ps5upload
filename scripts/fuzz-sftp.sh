#!/usr/bin/env bash
# Fuzz the SFTP backend's parsers (payload/tests/fuzz/fuzz_ssh.c) with libFuzzer + ASan + UBSan.
#   scripts/fuzz-sftp.sh <build-dir> [seconds per target, default 600] [targets: pre post parse]
# Needs a clang with libFuzzer (LLVM's own; Apple's has none): CLANG=/path/to/clang, else
# Homebrew's llvm is tried. Builds BearSSL and Monocypher instrumented, then runs each target for
# the given time with its seeds from payload/tests/fuzz/seeds/<target> (copied, never written).
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
OUT=${1:?build dir}
SECS=${2:-600}
shift 2 || true
TARGETS=${*:-pre post parse}
CLANG=${CLANG:-}
if [ -z "$CLANG" ]; then
  for c in /opt/homebrew/opt/llvm/bin/clang /usr/local/opt/llvm/bin/clang "$(command -v clang || true)"; do
    [ -x "$c" ] && CLANG=$c && break
  done
fi
SAN="-fsanitize=address,undefined -fno-sanitize-recover=undefined -fno-omit-frame-pointer -g -O1"
BR=$ROOT/third_party/bearssl
MONO=$ROOT/third_party/ava1/c/third_party/monocypher
SMB=$ROOT/payload/smb
mkdir -p "$OUT/br"
if [ ! -f "$OUT/libbearssl.a" ]; then
  for f in "$BR"/src/*/*.c; do
    o="$OUT/br/$(basename "$(dirname "$f")")_$(basename "$f" .c).o"
    "$CLANG" $SAN -w -I"$BR/inc" -I"$BR/src" -c "$f" -o "$o" &
    while [ "$(jobs -r | wc -l)" -ge 8 ]; do sleep 0.1; done
  done
  wait
  ar rcs "$OUT/libbearssl.a" "$OUT"/br/*.o
fi
"$CLANG" $SAN -w -c "$MONO/monocypher.c" -o "$OUT/mono.o"
SRCS="$SMB/ssh/ssh_buf.c $SMB/ssh/ssh_crypto.c $SMB/ssh/ssh_kex.c $SMB/ssh/ssh_key.c $SMB/ssh/ssh.c
      $SMB/ssh/sftp_wire.c $SMB/ssh/sftpfs.c $SMB/smbd_path.c"
id=0
for t in pre post parse; do
  "$CLANG" $SAN -fsanitize=fuzzer -DSSH_FUZZ -DFUZZ_TARGET_ID=$id -Wall -Wextra -Werror -Wno-unused-function \
    -I"$SMB" -I"$SMB/ssh" -I"$BR/inc" -I"$BR/src" -I"$MONO" -I"$ROOT/payload/include" \
    -o "$OUT/fuzz_$t" "$ROOT/payload/tests/fuzz/fuzz_ssh.c" $SRCS "$OUT/mono.o" "$OUT/libbearssl.a"
  id=$((id + 1))
done
for t in $TARGETS; do
  mkdir -p "$OUT/corpus_$t"
  [ -d "$ROOT/payload/tests/fuzz/seeds/$t" ] && cp -n "$ROOT/payload/tests/fuzz/seeds/$t"/* "$OUT/corpus_$t/" 2>/dev/null || true
  echo "== fuzz_$t for ${SECS}s"
  (cd "$OUT" && ./fuzz_$t -max_total_time="$SECS" -max_len=65536 -timeout=10 -rss_limit_mb=4096 \
     -print_final_stats=1 "corpus_$t" > "fuzz_$t.log" 2>&1) &
done
wait
for t in $TARGETS; do
  echo "== fuzz_$t"; grep -E "Done|stat::number_of_executed_units|stat::peak_rss|cov:|ERROR|SUMMARY" "$OUT/fuzz_$t.log" | tail -5
done
