#!/usr/bin/env bash
# PS5Upload Play (apps/play) in CI: engine-ci.yml's play-app job and publish.yml's build-payload.
#
#   scripts/play-app-ci.sh present                 present=true|false (for $GITHUB_OUTPUT): is the
#                                                  app in this tree (apps/play/Makefile)?
#   scripts/play-app-ci.sh images <file>           write the Docker images there now (one per line)
#   scripts/play-app-ci.sh save <before> <tar>     save the images the build added since <before>
#                                                  (its toolchain image) to <tar> for the cache;
#                                                  nothing is written when it added none
#   scripts/play-app-ci.sh build <out-dir>         make -C apps/play release, check the zip against
#                                                  VERSION, copy it to <out-dir> under its release
#                                                  name PS5Upload-Play-FAKE99261-<VERSION>.zip
#   scripts/play-app-ci.sh pkg <out-dir>           after `build`: make -C apps/play pkg (needs cargo),
#                                                  read the package back (title id, version, files),
#                                                  copy it to <out-dir> as
#                                                  PS5Upload-Play-PS5-FAKE99261-<VERSION>.pkg
#   scripts/play-app-ci.sh ps4 <out-dir>           after `build` (its assets): PS5Upload Play PS4 with
#                                                  the OpenOrbis toolchain (pinned, sha256 checked,
#                                                  kept in apps/play/.deps), our package writer, as
#                                                  Play-for-PS4-FAKE99262-<VERSION>.pkg
#                                                  (no "PS5" in this name: the store pkg-zone takes a release's
#                                                  file by its console's name, and takes none when two match)
#
# The app's Makefile builds in Docker and owns its image names; this script only notices which
# images appeared, so the cache needs no list that could drift from the app's build.
# SPDX-License-Identifier: GPL-3.0-or-later
set -euo pipefail
cd "$(dirname "$0")/.."

case "${1:-}" in
  present)
    if [ -f apps/play/Makefile ]; then echo "present=true"; else echo "present=false"; fi
    ;;
  images)
    [ -n "${2:-}" ] || { echo "usage: $0 images <file>" >&2; exit 2; }
    docker image ls --format '{{.Repository}}:{{.Tag}}' | grep -v '<none>' | sort -u > "$2"
    ;;
  save)
    [ -n "${2:-}" ] && [ -n "${3:-}" ] || { echo "usage: $0 save <before> <tar>" >&2; exit 2; }
    after="$(mktemp)"
    trap 'rm -f "$after"' EXIT
    docker image ls --format '{{.Repository}}:{{.Tag}}' | grep -v '<none>' | sort -u > "$after"
    new="$(comm -13 "$2" "$after" || true)"
    if [ -z "$new" ]; then
      echo "the build added no Docker image; nothing to cache"
      exit 0
    fi
    echo "caching: $new"
    # shellcheck disable=SC2086 # one image name per word
    docker save -o "$3" $new
    ;;
  build)
    [ -n "${2:-}" ] || { echo "usage: $0 build <out-dir>" >&2; exit 2; }
    out="$2"
    version="$(tr -d '[:space:]' < VERSION)"
    make -C apps/play release
    node scripts/check-play-version.mjs --dist
    mkdir -p "$out"
    zip="$(ls apps/play/dist/PS5Upload-Play-FAKE99261-*.zip)"
    cp -v "$zip" "$out/PS5Upload-Play-FAKE99261-${version}.zip"
    ;;
  ps4)
    [ -n "${2:-}" ] || { echo "usage: $0 ps4 <out-dir>" >&2; exit 2; }
    out="$(mkdir -p "$2" && cd "$2" && pwd)"
    version="$(tr -d '[:space:]' < VERSION)"
    # OpenOrbis PS4 Toolchain v0.5.4 (apps/play/docs/PS4_SPIKE.md), pinned by its published sha256.
    oo_url="https://github.com/OpenOrbis/OpenOrbis-PS4-Toolchain/releases/download/v0.5.4/toolchain-llvm-18.tar.gz"
    oo_sha="3c7cd5bb593ca74fa1c13fd59f3938dc0fc07985167f7275063019e63abe4526"
    deps="$PWD/apps/play/.deps/openorbis-0.5.4"
    if [ ! -d "$deps/PS4Toolchain" ]; then
      mkdir -p "$deps"
      curl -fsSL --retry 8 --retry-max-time 600 -o "$deps/toolchain.tar.gz" "$oo_url"
      got="$( (sha256sum "$deps/toolchain.tar.gz" 2>/dev/null || shasum -a 256 "$deps/toolchain.tar.gz") | cut -d' ' -f1)"
      [ "$got" = "$oo_sha" ] || { echo "OpenOrbis toolchain sha256 mismatch: $got" >&2; rm -f "$deps/toolchain.tar.gz"; exit 1; }
      tar -xzf "$deps/toolchain.tar.gz" -C "$deps"
      rm -f "$deps/toolchain.tar.gz"
      [ -d "$deps/PS4Toolchain" ] || mv "$deps"/*/PS4Toolchain "$deps/" 2>/dev/null || true
    fi
    tc="$(find "$deps" -maxdepth 3 -type d -name PS4Toolchain | head -1)"
    [ -n "$tc" ] || { echo "PS4Toolchain not found under $deps" >&2; exit 1; }
    work="$(mktemp -d)"
    make -C apps/play ps4-spike OO_PS4_TOOLCHAIN="$tc" PS4_OUT="$work"
    pkg="$(ls "$work"/UP9000-FAKE99262_00-PS5UPLOADPLAYPS4.pkg)"
    cp -v "$pkg" "$out/Play-for-PS4-FAKE99262-${version}.pkg"
    rm -rf "$work"
    ;;
  pkg)
    [ -n "${2:-}" ] || { echo "usage: $0 pkg <out-dir>" >&2; exit 2; }
    out="$2"
    version="$(tr -d '[:space:]' < VERSION)"
    make -C apps/play pkg
    pkg="apps/play/dist/PS5Upload-Play-PS5-FAKE99261-${version}.pkg"
    node scripts/check-play-version.mjs --pkg "$pkg"
    (cd engine && cargo run -q --locked -p ps5upload-fpkg --bin app-pkg -- \
      check "../$pkg" --title-id FAKE99261 --version "$version")
    mkdir -p "$out"
    cp -v "$pkg" "$out/PS5Upload-Play-PS5-FAKE99261-${version}.pkg"
    ;;
  *)
    echo "usage: $0 present | images <file> | save <before> <tar> | build <out-dir> | pkg <out-dir>" >&2
    exit 2
    ;;
esac
