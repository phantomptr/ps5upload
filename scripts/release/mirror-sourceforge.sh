#!/usr/bin/env bash
#
# Copy a promoted GitHub release to SourceForge, where the app finds it when GitHub doesn't answer.
#
#   scripts/release/mirror-sourceforge.sh vX.Y.Z --dry-run   # everything but the upload
#   scripts/release/mirror-sourceforge.sh vX.Y.Z
#   ... --to <folder or user@host:/path>                     # somewhere else than SourceForge
#
# On the mirror: <X.Y.Z>/<every release file>, and latest.json with latest.json.sig beside the
# version folders. Those two go last, when every file they name is there. Older versions stay.
#
# Only a file with the SHA-256 GitHub gives for it is sent, and after the upload the mirror's copy
# is compared again. Refused: a draft, a release that isn't promoted yet (the stable channel would
# get it from here), one whose latest.json isn't signed by a key the app has (the app would not
# use it), and one older than the mirror's latest.json.
#
# The files are kept in ~/.cache/ps5upload-mirror/<tag> (PS5UPLOAD_MIRROR_CACHE), so a run that
# broke off goes on; they are deleted when all is done.
#
# SSH: the key in ~/.config/sourceforge/id_ed25519 (SOURCEFORGE_KEY), the user phantomptr
# (SOURCEFORGE_USER). frs.sourceforge.net must be in ~/.ssh/known_hosts.

set -euo pipefail

usage() { echo "usage: $0 vX.Y.Z [--dry-run] [--to TARGET]" >&2; exit 2; }
tag="${1:-}"
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || usage
shift
version="${tag#v}"
target="${SOURCEFORGE_USER:-phantomptr}@frs.sourceforge.net:/home/frs/project/phantomptr/PS5Upload"
dry=0
while (( $# )); do
  case "$1" in
    --dry-run) dry=1 ;;
    --to) [[ -n "${2:-}" ]] || usage; target="${2%/}"; shift ;;
    *) usage ;;
  esac
  shift
done
die() { echo "mirror-sourceforge: $*" >&2; exit 1; }

here="$(cd "$(dirname "$0")" && pwd)"
cd "$here/../.."
key="${SOURCEFORGE_KEY:-$HOME/.config/sourceforge/id_ed25519}"
export RSYNC_RSH="ssh -i '$key' -o IdentitiesOnly=yes -o BatchMode=yes"

json="$(gh release view "$tag" --json isDraft,isPrerelease,assets)" || die "no release $tag"
[[ "$(jq -r .isDraft <<<"$json")" == false ]] || die "$tag is a draft"
[[ "$(jq -r .isPrerelease <<<"$json")" == false ]] || die "$tag is not promoted yet: apps on the stable channel would get it from the mirror"

work="${PS5UPLOAD_MIRROR_CACHE:-$HOME/.cache/ps5upload-mirror}/$tag"
mkdir -p "$work"
remote="$(mktemp -d)"
trap 'rm -rf "$remote"' EXIT

sha_of() { sha256sum "$1" | cut -d' ' -f1; }
names=()
while IFS=$'\t' read -r name digest; do
  [[ "$name" =~ ^[A-Za-z0-9][A-Za-z0-9._+-]*$ ]] || die "unexpected file name: $name"
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || die "GitHub gives no SHA-256 for $name"
  names+=("$name")
  if [[ ! -f "$work/$name" || "$(sha_of "$work/$name")" != "${digest#sha256:}" ]]; then
    echo "download  $name"
    gh release download "$tag" --pattern "$name" --dir "$work" --clobber
    [[ "$(sha_of "$work/$name")" == "${digest#sha256:}" ]] || die "$name does not have GitHub's SHA-256"
  fi
done < <(jq -r '.assets[] | "\(.name)\t\(.digest // "")"' <<<"$json")
echo "ok    ${#names[@]} files have GitHub's SHA-256"

files=()
for name in "${names[@]}"; do
  case "$name" in latest.json | latest.json.sig) ;; *) files+=("$work/$name") ;; esac
done
(( ${#files[@]} )) || die "$tag has no files"
[[ -f "$work/latest.json" && -f "$work/latest.json.sig" ]] || die "$tag has no signed latest.json: apps would not use the mirror"
REQUIRE_KEY=1 node "$here/sign-manifest.mjs" verify "$work/latest.json" "$work/latest.json.sig" \
  || die "latest.json is not signed by a key the app has"
[[ "$(jq -r .version "$work/latest.json")" == "$version" ]] || die "latest.json is not of $version"

# What the mirror has now. rsync says 23 when there is no such file (the first upload); anything
# else is a mirror that can't be read, and then nothing is known about it.
code=0
rsync -t "$target/latest.json" "$remote/latest.json" 2> "$remote/err" || code=$?
if (( code == 0 )); then
  has="$(jq -r .version "$remote/latest.json")" || die "the mirror's latest.json can't be read"
  echo "ok    the mirror has $has"
  [[ "$(printf '%s\n%s\n' "$has" "$version" | sort -V | tail -n 1)" == "$version" ]] \
    || die "the mirror has $has, newer than $version"
elif (( code != 23 )); then
  cat "$remote/err" >&2
  die "can't read $target"
else
  echo "ok    the mirror has no latest.json yet"
fi

if (( dry )); then
  echo "dry run, not sent to $target:"
  for f in "${files[@]}"; do echo "      $version/$(basename "$f")"; done
  echo "      latest.json.sig"
  echo "      latest.json"
  exit 0
fi

echo "send      ${#files[@]} files to $version/"
# The project's folder, on the first upload: rsync makes one missing level at a time.
mkdir "$remote/empty"
rsync -d "$remote/empty/" "$target/"
rsync -tc --partial "${files[@]}" "$target/$version/"
different="$(rsync -cn --out-format=%n "${files[@]}" "$target/$version/")"
[[ -z "$different" ]] || die "not the same on the mirror: $different"
echo "ok    ${#files[@]} files on the mirror are the same"
# Two files can't be swapped at once: in between, an app finds a signature that doesn't match and
# asks elsewhere.
rsync -tc "$work/latest.json.sig" "$target/latest.json.sig"
rsync -tc "$work/latest.json" "$target/latest.json"
different="$(rsync -cn --out-format=%n "$work/latest.json" "$work/latest.json.sig" "$target/")"
[[ -z "$different" ]] || die "not the same on the mirror: $different"
rm -rf "$work"
echo "mirror-sourceforge: $tag is on the mirror"
