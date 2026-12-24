#!/usr/bin/env bash
# A release's version as a PS4 app has it (NN.NN): see ps4-spike.sh. Refuses one that would not fit,
# or not be higher than the one before it.
set -euo pipefail
IFS=. read -r major minor patch <<< "${1:?usage: ps4-version.sh 14.0.1}"
first=$((14 + (major - 14) * 10 + minor))
if ((major < 14 || minor > 9 || patch > 99 || first > 99)); then
    echo "version $1 has no PS4 form (NN.NN)" >&2
    exit 1
fi
printf '%02d.%02d\n' "$first" "$patch"
