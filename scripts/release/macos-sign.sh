#!/usr/bin/env bash
#
# macOS release signing with the project's own certificate (#1022). Called by the
# build-client job in .github/workflows/publish.yml, only when the MACOS_SIGNING_P12_BASE64
# secret is set; without it releases are ad-hoc signed exactly as before.
#
# Why: an ad-hoc signature's designated requirement is the binary's own hash (cdhash), so
# every update is new code to macOS and the folder access a user allowed (Documents,
# Downloads, Desktop, network volumes) is asked again after each update. Signed with the SAME
# certificate every release, the designated requirement becomes
#   identifier "com.phantomptr.ps5upload" and certificate leaf = H"<the certificate's SHA-1>"
# which every later release meets, so the grants stay. The certificate is self-made: no
# Apple account and nothing to pay. It does not change what Gatekeeper says about a download
# (it is not notarized, like the ad-hoc builds) and it is never trusted by the Mac: codesign
# only needs its private key.
#
#   scripts/release/macos-sign.sh setup              import the .p12 into a keychain of its own,
#                                                    write MACOS_SIGNING_IDENTITY (the SHA-1) and
#                                                    MACOS_SIGNING_KEYCHAIN to $GITHUB_ENV
#   scripts/release/macos-sign.sh binary PATH ID     sign one program with identifier ID
#   scripts/release/macos-sign.sh check APP          the app's signature is this certificate's
#   scripts/release/macos-sign.sh cleanup            remove the keychain again
#
# Inputs for setup: MACOS_SIGNING_P12_BASE64 (the .p12, base64) and MACOS_SIGNING_P12_PASSWORD.
# The certificate must stay the same for every release: a new one resets every user's grants once.

set -euo pipefail

keychain_path() {
  printf '%s/ps5upload-signing.keychain-db' "${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
}

die() {
  echo "::error::$*" >&2
  exit 1
}

cmd="${1:-}"
case "$cmd" in
  setup)
    : "${MACOS_SIGNING_P12_BASE64:?MACOS_SIGNING_P12_BASE64 is not set}"
    : "${MACOS_SIGNING_P12_PASSWORD:?MACOS_SIGNING_P12_PASSWORD is not set}"
    kc="$(keychain_path)"
    work="$(mktemp -d)"
    trap 'rm -rf "$work"' EXIT
    printf '%s' "$MACOS_SIGNING_P12_BASE64" | base64 --decode >"$work/id.p12" \
      || die "MACOS_SIGNING_P12_BASE64 is not valid base64"
    # The keychain's own password only lives for this job.
    kc_pass="$(openssl rand -hex 24)"
    rm -f "$kc"
    security create-keychain -p "$kc_pass" "$kc"
    security set-keychain-settings -t 3600 -u "$kc"
    security unlock-keychain -p "$kc_pass" "$kc"
    security import "$work/id.p12" -k "$kc" -f pkcs12 -P "$MACOS_SIGNING_P12_PASSWORD" \
      -T /usr/bin/codesign >/dev/null \
      || die "could not import the .p12 (wrong MACOS_SIGNING_P12_PASSWORD, or not a PKCS#12 with its key)"
    # codesign may use the key without a prompt (there is nobody to answer one).
    security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$kc_pass" "$kc" >/dev/null
    # Tauri signs by identity name only, so the keychain goes on the search list too
    # (MACOS_SIGNING_SEARCH_LIST=0 leaves the list alone: a dry run on a developer's Mac).
    if [ "${MACOS_SIGNING_SEARCH_LIST:-1}" != 0 ]; then
      existing=()
      while IFS= read -r line; do
        line="${line#"${line%%[![:space:]]*}"}"
        line="${line%\"}"
        line="${line#\"}"
        [ -n "$line" ] && existing+=("$line")
      done < <(security list-keychains -d user)
      security list-keychains -d user -s "$kc" ${existing[@]+"${existing[@]}"}
    fi
    # The identity by its SHA-1: unambiguous, and what the designated requirement pins.
    # Listed without -v: a self-made certificate is not trusted ("CSSMERR_TP_NOT_TRUSTED"),
    # which codesign does not need.
    sha1="$(security find-identity -p codesigning "$kc" \
      | awk '/^[[:space:]]*[0-9]+\)/ { print $2; exit }')"
    [ -n "$sha1" ] || die "the .p12 holds no code-signing identity (it needs the Code Signing extended key usage)"
    echo "signing identity: $sha1"
    if [ -n "${GITHUB_ENV:-}" ]; then
      {
        echo "MACOS_SIGNING_IDENTITY=$sha1"
        echo "MACOS_SIGNING_KEYCHAIN=$kc"
      } >>"$GITHUB_ENV"
    fi
    ;;
  binary)
    path="${2:?usage: macos-sign.sh binary PATH IDENTIFIER}"
    ident="${3:?usage: macos-sign.sh binary PATH IDENTIFIER}"
    : "${MACOS_SIGNING_IDENTITY:?run setup first}"
    # No hardened runtime: the engine and the RAR helper run as before, only their identity
    # changes (the macOS firewall asks about a program by its signature too).
    codesign --force --sign "$MACOS_SIGNING_IDENTITY" --identifier "$ident" \
      ${MACOS_SIGNING_KEYCHAIN:+--keychain "$MACOS_SIGNING_KEYCHAIN"} "$path"
    codesign --verify --strict "$path"
    codesign -d -r- "$path" 2>&1 | sed -n 's/^designated => /designated: /p'
    ;;
  check)
    app="${2:?usage: macos-sign.sh check APP}"
    : "${MACOS_SIGNING_IDENTITY:?run setup first}"
    codesign --verify --deep --strict "$app" || die "$app does not verify"
    dr="$(codesign -d -r- "$app" 2>&1 | sed -n 's/^designated => //p')"
    echo "designated requirement: $dr"
    want_leaf="certificate leaf = H\"$(printf '%s' "$MACOS_SIGNING_IDENTITY" | tr '[:upper:]' '[:lower:]')\""
    case "$dr" in
      *"identifier \"com.phantomptr.ps5upload\""*"$want_leaf"*) ;;
      *) die "the app's designated requirement is not this certificate's: $dr" ;;
    esac
    ;;
  cleanup)
    kc="$(keychain_path)"
    if [ -f "$kc" ]; then security delete-keychain "$kc" || true; fi
    ;;
  *)
    echo "usage: $0 setup | binary PATH IDENTIFIER | check APP | cleanup" >&2
    exit 2
    ;;
esac
