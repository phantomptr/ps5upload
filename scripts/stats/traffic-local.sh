#!/usr/bin/env bash
# Records the repository's traffic (views, clones, referrers, popular paths) on the `stats`
# branch, from the owner's computer with the already signed-in `gh` CLI, so no token has to be
# stored anywhere. GitHub keeps 14 days of traffic, so missing a few days loses nothing:
# rows are merged by date (scripts/stats/traffic.mjs).
#
# It works in a temporary clone of the `stats` branch only: it never touches your checkouts and
# never switches their branches. Needs: gh (signed in with push access), git, node.
#
# Daily at 09:00 with launchd (macOS), from the root of a checkout:
#   sed "s#__REPO__#$PWD#g" scripts/stats/com.phantomptr.ps5upload.traffic.plist \
#     > ~/Library/LaunchAgents/com.phantomptr.ps5upload.traffic.plist
#   launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.phantomptr.ps5upload.traffic.plist
# Run once by hand: scripts/stats/traffic-local.sh   Remove: launchctl bootout "gui/$(id -u)/com.phantomptr.ps5upload.traffic"
set -euo pipefail

REPO="${STATS_REPO:-phantomptr/ps5upload}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/ps5upload-traffic.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

mkdir -p "$tmp/api"
for part in views clones popular/referrers popular/paths; do
  gh api "repos/$REPO/traffic/$part" > "$tmp/api/$(basename "$part").json"
done

# Pushes go through gh's own credentials, whatever git's helper is.
g() { git -c credential.helper= -c 'credential.helper=!gh auth git-credential' "$@"; }

if ! g clone --quiet --depth 1 --branch stats --single-branch "https://github.com/$REPO.git" "$tmp/stats" 2>/dev/null; then
  echo "traffic-local: no stats branch yet (the stats-snapshot workflow makes it on its first run)" >&2
  exit 1
fi

node "$here/traffic.mjs" --out "$tmp/stats" --dir "$tmp/api"

cd "$tmp/stats"
git add traffic.csv traffic-latest.json
if git diff --cached --quiet; then
  echo "traffic-local: nothing new"
  exit 0
fi
git -c user.name="stats (traffic-local)" -c user.email="41898282+github-actions[bot]@users.noreply.github.com" \
  commit --quiet -m "traffic $(date -u +%F)"
for _ in 1 2 3; do
  if g push --quiet origin HEAD:stats; then
    echo "traffic-local: pushed"
    exit 0
  fi
  g pull --quiet --rebase origin stats
done
echo "traffic-local: push failed" >&2
exit 1
