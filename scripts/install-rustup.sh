#!/usr/bin/env bash
# Installs Rust with rustup's own installer, by version: the file is refused unless it has the
# SHA-256 pinned here (install-ubuntu.sh and install-macos.sh call this; install-windows.ps1 and
# apps/play/docker/Dockerfile pin the same version themselves).
#
# Replaces `curl https://sh.rustup.rs | sh`, which ran whatever that address served that day.
# rustup checks every toolchain part it downloads against the release's own hashes.
#
# To update: change the version and the hashes (<url>.sha256 is beside each file), in all three files.
#
# Usage: scripts/install-rustup.sh [arguments for rustup-init]

set -euo pipefail

RUSTUP_VERSION="1.29.4"

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    target=x86_64-unknown-linux-gnu
    sha256=dd881cd289f588cae10e098b675fe77e2dc66cba7246a2ef2381f33a0f363c13 ;;
  Linux-aarch64)
    target=aarch64-unknown-linux-gnu
    sha256=62688ed6e38d7331725d3d7d6029811188350be85d74f07f6edf22929a8a9125 ;;
  Darwin-x86_64)
    target=x86_64-apple-darwin
    sha256=f97e49b1b02ec47930267463c8f1167971e1cef8b664ef98eabb891cdd420d40 ;;
  Darwin-arm64)
    target=aarch64-apple-darwin
    sha256=217d1f3386b158fa54c14e234bf59b060abfb955d511e2603e94ace0467796f8 ;;
  *)
    echo "install-rustup: no pinned rustup for $(uname -s) $(uname -m); see https://rustup.rs" >&2
    exit 1 ;;
esac

dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
curl --proto '=https' --tlsv1.2 --fail --location --silent --show-error --retry 3 \
  --output "$dir/rustup-init" "https://static.rust-lang.org/rustup/archive/$RUSTUP_VERSION/$target/rustup-init"
got="$( (sha256sum "$dir/rustup-init" 2>/dev/null || shasum -a 256 "$dir/rustup-init") | cut -d' ' -f1)"
if [ "$got" != "$sha256" ]; then
  echo "install-rustup: rustup-init $RUSTUP_VERSION has SHA-256 '$got', expected $sha256" >&2
  exit 1
fi
chmod +x "$dir/rustup-init"
"$dir/rustup-init" "$@"
