#!/usr/bin/env bash
#
# How publish.yml publishes a release: as a draft, as the latest one, or as a release that leaves
# "latest" where it is.
#
#   scripts/release/release-channel.sh vX.Y.Z <full: true|false>
#
# Prints draft=... and make_latest=... for $GITHUB_OUTPUT. A lookup that fails is not a "no":
# after three tries it exits 1, and nothing is published over what could not be read.
#
# full=false means a draft, which only we see until verify-release.sh --publish, except for a tag
# that is out already: a late re-run of a phone build publishes the release once more, and as a draft
# that would take it away from everyone who follows "latest" (the updater, the iPhone source, the site).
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
  # Finds published releases only, never a draft.
  out="$(lookup "repos/$GITHUB_REPOSITORY/releases/tags/$tag" .tag_name)"
  if [ -z "$out" ]; then
    echo "draft=true"
    echo "make_latest=false"
    exit 0
  fi
  echo "::notice::$tag is out already: it stays out" >&2
fi

version="${tag#v}"
latest_tag="$(lookup "repos/$GITHUB_REPOSITORY/releases/latest" .tag_name)"
latest="${latest_tag#v}"
echo "draft=false"
if [ -n "$latest" ] && [ "$latest" != "$version" ] \
    && [ "$(printf '%s\n%s\n' "$version" "$latest" | sort -V | head -n 1)" = "$version" ]; then
  echo "::warning::$version is older than the latest release ($latest_tag): published, latest stays on $latest_tag" >&2
  echo "make_latest=false"
else
  echo "make_latest=true"
fi
