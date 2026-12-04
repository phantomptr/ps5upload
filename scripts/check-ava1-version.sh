#!/bin/sh
# The Rust side takes the `ava1` crate from crates.io, the payload builds the C side from the
# third_party/ava1 submodule: both must be the same release (`make ava1-version-check`, CI's ava1
# job). Fails when
#   - engine/Cargo.toml or client/src-tauri/Cargo.toml pins another ava1 than the submodule's
#     Cargo.toml version, or
#   - the submodule is not checked out at exactly the tag v<that version>: a submodule ahead of
#     (or behind) the published release ships C that no crates.io release matches.
# The tag is looked up in the submodule; when it is not there (CI checks submodules out shallow,
# without tags) it is fetched from the submodule's origin, the AVA1 repository.
set -eu
cd "$(dirname "$0")/.."

sub=third_party/ava1
[ -f "$sub/Cargo.toml" ] || {
	echo "ava1-version-check: $sub is empty; run: git submodule update --init $sub" >&2
	exit 1
}
want=$(sed -n 's/^version = "\(.*\)"/\1/p' "$sub/Cargo.toml" | head -1)
for f in engine/Cargo.toml client/src-tauri/Cargo.toml; do
	got=$(sed -n 's/^ava1 = "=\{0,1\}\([^"]*\)"/\1/p' "$f")
	if [ "$got" != "$want" ]; then
		echo "$f pins ava1 $got, the $sub submodule is $want" >&2
		exit 1
	fi
done

tag="v$want"
tag_commit() { git -C "$sub" rev-parse -q --verify "refs/tags/$tag^{commit}" 2>/dev/null; }
if ! tagged=$(tag_commit); then
	if ! git -C "$sub" fetch -q --no-tags --depth=1 origin "+refs/tags/$tag:refs/tags/$tag" 2>/dev/null ||
		! tagged=$(tag_commit); then
		echo "ava1-version-check: no tag $tag in $sub, and fetching it from its origin failed." >&2
		echo "  Is AVA1 $want tagged and published? Offline: git -C $sub fetch --tags (when back online)." >&2
		exit 1
	fi
fi
head=$(git -C "$sub" rev-parse HEAD)
if [ "$head" != "$tagged" ]; then
	at=$(git -C "$sub" describe --tags --always HEAD 2>/dev/null || echo "$head")
	echo "ava1-version-check: $sub is at $at ($head), not at $tag ($tagged)." >&2
	echo "  The C the payload builds must be the released $want: check out $tag in $sub, or tag and" >&2
	echo "  publish a new AVA1 release from this commit and pin it in engine/ and client/src-tauri/." >&2
	exit 1
fi
echo "ava1 $want: crates.io pin matches the submodule, which is at $tag"
