#!/usr/bin/env bash
#
# Self-test for pick-appimage.sh: a stub AppImage answers --appimage-extract.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# stub <path> <program inside> <bytes>
stub() {
  mkdir -p "$(dirname "$1")"
  cat >"$1" <<STUB
#!/usr/bin/env bash
[ "\$1" = --appimage-extract ] || exit 9
[ "\$2" = "usr/bin/$2" ] || exit 0
mkdir -p squashfs-root/usr/bin && echo app >"squashfs-root/usr/bin/$2"
exit 0
STUB
  head -c "$3" /dev/zero >>"$1"
  chmod +x "$1"
}

fails=0
# check <what> <wanted: ok|error text> <bundle>
check() {
  local out rc=0
  out="$("$here/pick-appimage.sh" "$3" 1 2>&1)" || rc=$?
  if { [ "$2" = ok ] && [ "$rc" -eq 0 ] && [ "$out" = "$3/appimage/PS5Upload_1_amd64.AppImage" ]; } \
    || { [ "$2" != ok ] && [ "$rc" -ne 0 ] && [[ "$out" == *"$2"* ]]; }; then
    echo "ok   $1"
  else
    echo "FAIL $1: rc=$rc $out"
    fails=$((fails + 1))
  fi
}

stub "$tmp/a/appimage/tools/linuxdeploy-x86_64.AppImage" linuxdeploy 1200000
stub "$tmp/a/appimage/PS5Upload_1_amd64.AppImage" ps5upload-desktop 1200000
check "the app is picked, not the bundler's tools beside it" ok "$tmp/a"

stub "$tmp/b/appimage/tools/linuxdeploy-x86_64.AppImage" linuxdeploy 1200000
check "tools alone are no app" "found 0" "$tmp/b"

stub "$tmp/c/appimage/PS5Upload_1_amd64.AppImage" ps5upload-desktop 10
check "a stump is refused" "not the whole app" "$tmp/c"

stub "$tmp/d/appimage/PS5Upload_1_amd64.AppImage" linuxdeploy 1200000
check "another program under the app's name is refused" "not PS5Upload" "$tmp/d"

[ "$fails" -eq 0 ]
