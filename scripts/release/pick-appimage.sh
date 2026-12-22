#!/usr/bin/env bash
#
# Print the path of the AppImage `tauri build` made, after checking that it is
# PS5Upload. Used by the Linux legs of .github/workflows/publish.yml.
#
# The bundler also keeps its own tools as AppImages below the same folder
# (bundle/appimage/tools). 13.1.55 shipped one of those, linuxdeploy, as the app:
# the first *.AppImage found anywhere below bundle/. So: only the folder itself,
# exactly one, of a size only the app has, and with the app's program inside.
#
# Usage: pick-appimage.sh <bundle dir> [smallest size in MB]
set -euo pipefail

bundle="${1:?usage: pick-appimage.sh <bundle dir> [smallest size in MB]}"
min_mb="${2:-100}"

fail() {
  echo "::error::$1" >&2
  exit 1
}

found=()
while IFS= read -r f; do found+=("$f"); done \
  < <(find "$bundle/appimage" -maxdepth 1 -type f -name '*.AppImage' 2>/dev/null)
[ "${#found[@]}" -eq 1 ] || fail "expected one AppImage in $bundle/appimage, found ${#found[@]}"
app="${found[0]}"

size=$(($(wc -c <"$app")))
[ "$size" -ge $((min_mb * 1000 * 1000)) ] \
  || fail "$app is only $size bytes: that is not the whole app"

# What is inside, by the AppImage itself. In a folder of its own, removed after.
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
chmod +x "$app"
abs="$(cd "$(dirname "$app")" && pwd)/$(basename "$app")"
(cd "$tmp" && "$abs" --appimage-extract 'usr/bin/ps5upload-desktop' >/dev/null) \
  || fail "$app could not be opened"
[ -s "$tmp/squashfs-root/usr/bin/ps5upload-desktop" ] \
  || fail "$app holds no ps5upload-desktop: that is not PS5Upload"

echo "$app"
