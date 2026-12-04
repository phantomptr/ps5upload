#!/usr/bin/env bash
#
# After a release: a short smoke check on a real PS5 (scripts/release/console-smoke.mjs says what
# it checks). Takes the console lock first, so it never runs beside another session's console test.
#
#   scripts/release/console-smoke.sh <console ip> [X.Y.Z]
#   make console-smoke HOST=<console ip> [V=X.Y.Z]
#
# Environment:
#   PS5UPLOAD_SMOKE_ENGINE     engine URL (default http://127.0.0.1:19200, the Docker engine)
#   PS5UPLOAD_SMOKE_CONTAINER  the engine's container ("" for an engine on this machine)
#   PS5UPLOAD_SMOKE_PKG        a small known-good PS5 test .pkg for the Stream & Install step
#                              (skipped without one; PS4 packages are always refused)
#   PS5UPLOAD_SMOKE_LOCK       a lock command used as `<cmd> acquire <name> <minutes> <note>` and
#                              `<cmd> release <name>` (exit 1 from acquire: held by someone else).
#                              Unset: no lock.
#   PS5UPLOAD_SMOKE_LOCK_NAME  the lock's name (default ps5upload-consoles)
#   PS5UPLOAD_SMOKE_LOCK_WAIT  minutes to wait for a held lock (default 60)
#
# Exit status: 0 PASS, 1 FAIL, 2 bad usage or the lock never came free.

set -uo pipefail

HOST="${1:-}"
VERSION="${2:-}"
if [[ -z "$HOST" || "$#" -gt 2 ]]; then
  echo "usage: scripts/release/console-smoke.sh <console ip> [X.Y.Z]" >&2
  exit 2
fi
cd "$(dirname "$0")/../.." || exit 2

LOCK="${PS5UPLOAD_SMOKE_LOCK:-}"
LOCK_NAME="${PS5UPLOAD_SMOKE_LOCK_NAME:-ps5upload-consoles}"
LOCK_WAIT="${PS5UPLOAD_SMOKE_LOCK_WAIT:-60}"
held=0
release() {
  if (( held )); then
    "$LOCK" release "$LOCK_NAME" >/dev/null 2>&1 && echo "console-smoke: released $LOCK_NAME"
    held=0
  fi
}
trap release EXIT
trap 'release; exit 130' INT TERM

if [[ -n "$LOCK" ]]; then
  deadline=$(( $(date +%s) + LOCK_WAIT * 60 ))
  until "$LOCK" acquire "$LOCK_NAME" 30 "console smoke $HOST${VERSION:+ $VERSION}"; do
    if (( $(date +%s) >= deadline )); then
      echo "console-smoke: $LOCK_NAME still held after $LOCK_WAIT minutes; nothing was run" >&2
      exit 2
    fi
    echo "console-smoke: waiting for $LOCK_NAME..."
    sleep 30
  done
  held=1
else
  echo "console-smoke: no PS5UPLOAD_SMOKE_LOCK set; running without a console lock"
fi

args=(--host "$HOST")
[[ -n "$VERSION" ]] && args+=(--version "$VERSION")
node scripts/release/console-smoke.mjs "${args[@]}"
