#!/usr/bin/env bash
# Installs Playwright's Chromium and the system packages it needs on a CI runner.
#
# `playwright install --with-deps` runs apt with no timeout: a dead Ubuntu mirror once held a job
# for 35 minutes, until its limit (#1408). Here Playwright only names the packages, and
# scripts/ci-apt.sh gets them, bounded and from another mirror after a failed try.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$here/../client"

# Exits 1 when it has packages to name.
deps="$(npx playwright install-deps --dry-run chromium)" || true
case "$deps" in
  *"All system dependencies are installed"*) ;;
  *"Missing system dependencies"*)
    mapfile -t packages < <(printf '%s\n' "$deps" | sed -n 's/^  \([^ ]*\)$/\1/p')
    bash "$here/ci-apt.sh" --no-install-recommends "${packages[@]}"
    ;;
  *)
    echo "ci-chromium: Playwright did not say which packages it needs; it installs them itself" >&2
    npx playwright install-deps chromium
    ;;
esac
npx playwright install chromium
