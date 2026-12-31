#!/usr/bin/env bash
#
# Check a GitHub release, and publish it as the latest when it is whole.
#
#   scripts/release/verify-release.sh vX.Y.Z            # check only
#   scripts/release/verify-release.sh vX.Y.Z --publish  # check, then make it the latest release
#
# publish.yml collects the files in a draft, which only we can see; there are no pre-releases.
# (--promote, the word until 14.0.22, does the same as --publish.)
#
# Checks that the release exists and carries every asset publish.yml uploads, none of them empty. The expected names are
# read from publish.yml itself (the "Every expected asset is present" list, the optional
# phone builds it copies, the manifests it writes with --out, and the LICENSE it copies in), so
# this cannot drift from the workflow, and the two counts on the last line agree on a complete
# release. The Android APKs and the iPhone IPA are optional there (their jobs are
# continue-on-error) and only warn here. latest.json.sig is not: the app takes no update without it.
#
# Also checks that each asset is the file publish.yml built: GitHub's SHA-256 of it must be the one
# in the release's build attestation. One attestation names every asset, so only latest.json (a
# few KB, different in every release) is downloaded, for `gh attestation verify`, which checks the
# signature and that publish.yml made it. A latest.json.sig is downloaded with it and has to be one
# by a key the app has (sign-manifest.mjs). Read only.
#
# --publish runs `gh release edit vX.Y.Z --draft=false --latest` once every check
# passes, and refuses a version older than the current latest release. That also fires docker-engine.yml's `promote` job (:latest and :<major.minor>), and it
# redeploys the website (its release snapshot and iPhone source list published releases only).

set -euo pipefail

usage() { echo "usage: $0 vX.Y.Z [--publish]" >&2; exit 2; }
tag="${1:-}"
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([-+._A-Za-z0-9]*)?$ ]] || usage
publish=0
case "${2:-}" in
  "") ;;
  --publish | --promote) publish=1 ;;
  *) usage ;;
esac
version="${tag#v}"

cd "$(dirname "$0")/../.."
workflow=.github/workflows/publish.yml

# Required: the quoted names in the presence check, one per line.
required="$(grep -oE '^ *"(PS5Upload|ps5upload)[^"$]*\$\{TAG_VERSION\}[^"$]*"' "$workflow" \
  | tr -d ' "' | sed "s/\${TAG_VERSION}/$version/")"
# Optional phone builds: the fixed release/ names publish.yml copies them to (no ${arch}).
optional="$(grep -oE '"release/(PS5Upload|ps5upload)[^"$]*\$\{TAG_VERSION\}[^"$]*"' "$workflow" \
  | tr -d '"' | sed -e 's#^release/##' -e "s/\${TAG_VERSION}/$version/" | sort -u \
  | grep -vxF -f <(printf '%s\n' "$required"))"
# Generated manifests (--out release/<name>).
manifests="$(grep -oE -- '--out release/[A-Za-z0-9._-]+' "$workflow" | sed 's#--out release/##' | sort -u)"
# Files copied in under a fixed name (cp ... release/<name>: the LICENSE that ships with the binaries).
fixed="$(grep -oE 'cp( -[a-z]+)* [A-Za-z0-9._/-]+ release/[A-Za-z0-9._-]+$' "$workflow" | sed 's#.* release/##' | sort -u)"
# PS5Upload Play's zip is copied like the phone builds (so it reads as optional above), but
# publish.yml requires it once the app is in the tree (apps/play/Makefile): so does this, judged by
# the tag's tree (this checkout's when the tag is not fetched here).
play="PS5Upload-Play-FAKE99261-$version.zip"
if grep -qxF "$play" <<<"$optional"; then
  if git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
    git cat-file -e "$tag:apps/play/Makefile" 2>/dev/null && play_required=1 || play_required=0
  else
    [[ -f apps/play/Makefile ]] && play_required=1 || play_required=0
  fi
  if (( play_required )); then
    optional="$(grep -vxF "$play" <<<"$optional" || true)"
    required="$(printf '%s\n%s' "$required" "$play")"
  fi
fi
# Its package (PS5Upload-Play-PS5-FAKE99261-<v>.pkg), the same way, once the tag's apps/play/Makefile
# has the `pkg` target that builds it (publish.yml requires it from then on).
play_pkg="PS5Upload-Play-PS5-FAKE99261-$version.pkg"
if grep -qxF "$play_pkg" <<<"$optional"; then
  if git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
    git show "$tag:apps/play/Makefile" 2>/dev/null | grep -q '^pkg:' && pkg_required=1 || pkg_required=0
  else
    [[ -f apps/play/Makefile ]] && grep -q '^pkg:' apps/play/Makefile && pkg_required=1 || pkg_required=0
  fi
  if (( pkg_required )); then
    optional="$(grep -vxF "$play_pkg" <<<"$optional" || true)"
    required="$(printf '%s\n%s' "$required" "$play_pkg")"
  fi
fi
# PS5Upload Play PS4 (Play-for-PS4-FAKE99262-<v>.pkg), once the tag's apps/play/Makefile has
# the `ps4-spike` target that builds it (publish.yml requires it from then on).
play_ps4="Play-for-PS4-FAKE99262-$version.pkg"
# Releases up to 14.0.8 have it under its old name.
if git show "$tag:scripts/play-app-ci.sh" 2>/dev/null | grep -q 'PS5Upload-Play-PS4-FAKE99262'; then
  play_ps4="PS5Upload-Play-PS4-FAKE99262-$version.pkg"
fi
if git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
  git show "$tag:apps/play/Makefile" 2>/dev/null | grep -q '^ps4-spike:' && ps4_required=1 || ps4_required=0
else
  [[ -f apps/play/Makefile ]] && grep -q '^ps4-spike:' apps/play/Makefile && ps4_required=1 || ps4_required=0
fi
if (( ps4_required )); then
  optional="$(grep -vxF "$play_ps4" <<<"$optional" || true)"
  required="$(printf '%s\n%s' "$required" "$play_ps4")"
fi
if ! grep -qxF LICENSE <<<"$fixed"; then
  echo "verify-release: $workflow no longer copies LICENSE into release/; did that step change shape?" >&2
  exit 2
fi

# The app takes no update without it (#1442).
if grep -qF 'release/latest.json.sig' "$workflow"; then
  required="$(printf '%s\n%s' "$required" latest.json.sig)"
fi

n_required="$(printf '%s\n' "$required" | grep -c .)"
if (( n_required < 20 )); then
  echo "verify-release: read only $n_required required names from $workflow; did its asset list change shape?" >&2
  exit 2
fi

json="$(gh release view "$tag" --json isPrerelease,isDraft,url,assets 2>&1)" || {
  echo "verify-release: no release $tag ($json)" >&2
  exit 1
}

fail=0
warn=0
if [[ "$(jq -r .isDraft <<<"$json")" == true ]]; then
  echo "note  $tag is a draft: nobody else sees it yet"
fi
if [[ "$(jq -r .isPrerelease <<<"$json")" == true ]]; then
  echo "FAIL  $tag is a pre-release, and we make none: gh release edit $tag --prerelease=false"; fail=1
fi

# name<TAB>size for every asset on the release.
assets="$(jq -r '.assets[] | "\(.name)\t\(.size)"' <<<"$json")"
size_of() { awk -F'\t' -v n="$1" '$1 == n { print $2; found=1 } END { if (!found) print "" }' <<<"$assets"; }
human() { awk -v b="$1" 'BEGIN { split("B KiB MiB GiB", u); i=1; while (b >= 1024 && i < 4) { b /= 1024; i++ } printf (i == 1 ? "%d %s" : "%.1f %s"), b, u[i] }'; }

check() { # name, kind (required|optional)
  local size; size="$(size_of "$1")"
  if [[ -z "$size" ]]; then
    if [[ "$2" == optional ]]; then echo "warn  missing (optional): $1"; warn=1
    else echo "FAIL  missing: $1"; fail=1; fi
  elif [[ "$size" == 0 ]]; then
    echo "FAIL  empty: $1"; fail=1
  # 13.1.55 shipped a small tool in place of the app: the whole Linux app is over 200 MB.
  elif [[ "$1" == PS5Upload-*linux*.AppImage || "$1" == PS5Upload-*linux*.zip ]] && (( size < 100 * 1024 * 1024 )); then
    echo "FAIL  too small to hold the app ($(human "$size")): $1"; fail=1
  else
    printf 'ok    %10s  %s\n' "$(human "$size")" "$1"
  fi
}

expected=0
while IFS= read -r n; do [[ -n "$n" ]] && { check "$n" required; expected=$((expected + 1)); }; done <<<"$required"
while IFS= read -r n; do [[ -n "$n" ]] && { check "$n" required; expected=$((expected + 1)); }; done <<<"$manifests"
while IFS= read -r n; do [[ -n "$n" ]] && { check "$n" required; expected=$((expected + 1)); }; done <<<"$fixed"
while IFS= read -r n; do [[ -n "$n" ]] && { check "$n" optional; expected=$((expected + 1)); }; done <<<"$optional"

extra="$(cut -f1 <<<"$assets" | grep -vxF -f <(printf '%s\n' "$required" "$manifests" "$fixed" "$optional" | grep .) || true)"
if [[ -n "$extra" ]]; then
  echo "note  not in publish.yml's list (left alone):"
  while IFS= read -r n; do echo "        $n"; done <<<"$extra"
fi

# The attested digests: "sha256<TAB>name" for every file in latest.json's attestation(s). More than
# one when publish ran again for the tag without changing latest.json.
attested=""
if [[ -n "$(size_of latest.json)" ]]; then
  repo="$(gh repo view --json nameWithOwner --jq .nameWithOwner)" || repo=""
  tmp="$(mktemp -d)"
  if [[ -n "$repo" ]] \
      && gh release download "$tag" --pattern latest.json --dir "$tmp" >&2 \
      && gh attestation verify "$tmp/latest.json" --repo "$repo" \
        --signer-workflow "$repo/.github/workflows/publish.yml" --format json > "$tmp/attestation.json"; then
    attested="$(jq -r '.[].verificationResult.statement.subject[] | "\(.digest.sha256)\t\(.name)"' "$tmp/attestation.json")" || attested=""
  fi
  if [[ -n "$(size_of latest.json.sig)" ]]; then
    if gh release download "$tag" --pattern latest.json.sig --dir "$tmp" >&2 \
        && said="$(node scripts/release/sign-manifest.mjs verify "$tmp/latest.json" "$tmp/latest.json.sig" 2>&1)"; then
      echo "ok    $said"
    else
      echo "FAIL  latest.json.sig does not check out: ${said:-not downloaded}"; fail=1
    fi
  fi
  rm -rf "$tmp"
fi
if [[ -z "$attested" ]]; then
  echo "FAIL  no build attestation of $tag's latest.json could be verified (above)"; fail=1
else
  n_attested=0
  while IFS=$'\t' read -r n digest; do
    [[ -n "$n" ]] || continue
    if [[ "$digest" != sha256:* ]]; then
      echo "FAIL  GitHub gives no SHA-256 for: $n"; fail=1
    elif grep -qxF "${digest#sha256:}"$'\t'"$n" <<<"$attested"; then
      n_attested=$((n_attested + 1))
    else
      echo "FAIL  not the file publish.yml attested ($digest): $n"; fail=1
    fi
  done <<<"$(jq -r '.assets[] | "\(.name)\t\(.digest // "")"' <<<"$json")"
  echo "ok    $n_attested assets have the SHA-256 that publish.yml attested"
fi

total="$(grep -c . <<<"$assets" || true)"
echo "---"
echo "$tag: $total assets on the release, $expected expected ($(jq -r .url <<<"$json"))"
if (( fail )); then
  echo "verify-release: $tag is NOT complete" >&2
  exit 1
fi
(( warn )) && echo "verify-release: complete apart from the optional files above"
(( warn )) || echo "verify-release: complete"

if (( publish )); then
  # Never backwards. `--latest` moves GitHub's "latest" pointer even onto an older version, and
  # everything stable follows that pointer: the desktop updater (releases/latest/download/
  # latest.json), the iPhone source, the website, and docker-engine.yml's promote job, whose
  # own never-backwards check compares against that same pointer and so would move :latest
  # back too. Publishing an old draft after a newer one is out is a mistake to stop here.
  latest_err="$(mktemp)"
  if latest_tag="$(gh api "repos/{owner}/{repo}/releases/latest" --jq .tag_name 2>"$latest_err")"; then
    latest="${latest_tag#v}"
    if [[ "$latest" != "$version" ]] \
        && [[ "$(printf '%s\n%s\n' "$version" "$latest" | sort -V | head -n 1)" == "$version" ]]; then
      rm -f "$latest_err"
      echo "verify-release: NOT published: $tag is older than the latest release, $latest_tag." >&2
      echo "  It would move the stable channel (updater, iPhone source, site, :latest) back." >&2
      echo "  To publish it without moving latest: gh release edit $tag --draft=false --latest=false" >&2
      exit 1
    fi
  elif ! grep -q 'HTTP 404' "$latest_err"; then
    # No answer is not "there is no latest": do not guess.
    cat "$latest_err" >&2
    rm -f "$latest_err"
    echo "verify-release: NOT published: could not read the latest release (above)" >&2
    exit 1
  fi
  rm -f "$latest_err"
  gh release edit "$tag" --draft=false --latest
  echo "$tag is out, as the latest release"
  # The website's release snapshot and the iPhone (AltStore) source list published releases only:
  # the deploy that publish started ran while this was still a draft.
  gh workflow run pages.yml --ref main \
    && echo "started the website deploy (pages.yml) for the release" \
    || echo "warn  could not start pages.yml; run: gh workflow run pages.yml --ref main"
fi
