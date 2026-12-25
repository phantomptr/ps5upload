#!/usr/bin/env bash
#
# How publish.yml publishes a release: as a pre-release, as the latest one, or as a full release that
# leaves "latest" where it is.
#
#   scripts/release/release-channel.sh vX.Y.Z <full: true|false>
#
# Prints prerelease=... and make_latest=... for $GITHUB_OUTPUT. A lookup that fails is not a "no":
# after three tries it exits 1, and nothing is published over what could not be read.
#
# full=false means a pre-release, except for a tag that was promoted already: a late re-run of a
# phone build publishes the release once more, and as a pre-release that would take it away from
# everyone who follows "latest" (the updater, the iPhone source, the site).
# full=true makes it the latest, except when a newer version is: that one stays the latest.
set -euo pipefail

tag="${1:?usage: release-channel.sh vX.Y.Z true|false}"
full="${2:?usage: release-channel.sh vX.Y.Z true|false}"
pause="${RELEASE_CHANNEL_POLL:-10}"
err="$(mktemp)"
trap 'rm -f "$err"' EXIT

# lookup <api path> <jq>: the answer, or nothing for "there is no such release" (HTTP 404).
lookup() {
  local out attempt
  for attempt in 1 2 3; do
    if out="$(gh api "$1" --jq "$2" 2>"$err")"; then
      printf '%s' "$out"
      return 0
    fi
    if grep -q 'HTTP 404' "$err"; then
      return 0
    fi
    echo "release lookup failed (attempt $attempt):" >&2
    cat "$err" >&2
    sleep $((attempt * pause))
  done
  echo "::error::could not read $1 (GitHub API error above); not publishing over it." >&2
  return 1
}

if [ "$full" != true ]; then
  prerelease="$(lookup "repos/$GITHUB_REPOSITORY/releases/tags/$tag" .prerelease)"
  if [ "$prerelease" != false ]; then
    echo "prerelease=true"
    echo "make_latest=legacy"
    exit 0
  fi
  echo "::notice::$tag is promoted already: it stays a full release" >&2
fi

version="${tag#v}"
latest_tag="$(lookup "repos/$GITHUB_REPOSITORY/releases/latest" .tag_name)"
latest="${latest_tag#v}"
echo "prerelease=false"
if [ -n "$latest" ] && [ "$latest" != "$version" ] \
    && [ "$(printf '%s\n%s\n' "$version" "$latest" | sort -V | head -n 1)" = "$version" ]; then
  echo "::warning::$version is older than the latest release ($latest_tag): published as a full release, latest stays on $latest_tag" >&2
  echo "make_latest=false"
else
  echo "make_latest=true"
fi
