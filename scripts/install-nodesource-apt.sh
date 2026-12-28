#!/usr/bin/env bash
# Adds NodeSource's apt repository for one Node.js major version on an Ubuntu or Debian host, so
# `apt-get update` then `apt-get install nodejs` work.
#
# Replaces `curl https://deb.nodesource.com/setup_26.x | sudo bash`: that ran a mutable remote
# script as root. Here the only thing fetched is the signing key, refused unless it has the pinned
# fingerprint, and apt checks the packages against it (as scripts/install-llvm-apt.sh does).
#
# Usage: sudo scripts/install-nodesource-apt.sh 26

set -euo pipefail

# NodeSource's repository key (NSolid <nsolid-gpg@nodesource.com>)
KEY_FINGERPRINT="6F71F525282841EEDAF851B42F59B5F99B1BE0B4" # gitleaks:allow (a public key's fingerprint)
KEY_URL="https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key"
KEYRING="/etc/apt/keyrings/nodesource.gpg"

version="${1:-}"
case "$version" in
  ""|*[!0-9]*) echo "usage: $0 <Node.js major version>" >&2; exit 2 ;;
esac

command -v gpg >/dev/null || { echo "install-nodesource-apt: gpg is required (apt-get install gnupg)" >&2; exit 1; }

key="$(mktemp)"
trap 'rm -f "$key"' EXIT
curl --fail --location --silent --show-error --retry 3 --retry-delay 5 --output "$key" "$KEY_URL"
fingerprint="$(gpg --show-keys --with-colons "$key" | awk -F: '$1 == "fpr" { print $10; exit }')"
if [ "$fingerprint" != "$KEY_FINGERPRINT" ]; then
  echo "install-nodesource-apt: signing key has fingerprint '$fingerprint', expected $KEY_FINGERPRINT" >&2
  exit 1
fi

install -d -m 0755 "$(dirname "$KEYRING")"
gpg --batch --yes --dearmor --output "$KEYRING" "$key"
chmod 0644 "$KEYRING"
echo "deb [arch=$(dpkg --print-architecture) signed-by=$KEYRING] https://deb.nodesource.com/node_$version.x nodistro main" \
  > /etc/apt/sources.list.d/nodesource.list
# Before the distribution's own nodejs package, whatever its version.
printf 'Package: nodejs\nPin: origin deb.nodesource.com\nPin-Priority: 600\n' > /etc/apt/preferences.d/nodejs
echo "Added deb.nodesource.com for Node.js $version; run apt-get update next."
