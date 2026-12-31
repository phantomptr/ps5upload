#!/usr/bin/env bash
#
# Fast release: the owner's "just ship it" path for a small change. Bare checks only, no wait for
# CI. There is no pre-release: once every file is there and checked, it goes out as the latest.
#
#   scripts/release/fast-release.sh <X.Y.Z>          # from a branch with the change committed
#   scripts/release/fast-release.sh <X.Y.Z> --gate   # the same, but merge only on a green PR gate
#   make fast-release V=<X.Y.Z>                      # make fast-release V=<X.Y.Z> GATE=1 for --gate
#
# What it does, in order (stops at the first failure):
#   1. Checks the setup: the active gh account is phantomptr, you are on a branch (not main), the
#      tree is clean, the branch contains origin/main, and vX.Y.Z does not exist yet.
#   2. Catches the branch up with the last release (RELEASING.md §5) when nobody did: version files
#      to that release, CHANGELOG.md from its tag with this branch's "## Unreleased" text on top.
#   3. Bare checks, a few minutes at most, on what the branch changed: i18n coverage, the
#      old-protocol check, the embedded guest/pad pages (rebuilt and committed when stale), the C rename
#      audit when payload C changed, engine fmt when Rust changed, client typecheck + lint when
#      the client changed, and the stress gate on new or changed tests (scripts/stress-new-tests.mjs;
#      STRESS=0 skips it).
#   4. Pushes, opens a PR and squash-merges it with --admin at once (no CI wait).
#      With --gate: through scripts/release/merge-when-green.sh instead, which waits for the PR
#      gate, re-runs an infrastructure failure once, and merges ONLY on a pass (about 20 minutes
#      more; nothing is merged or tagged if the gate fails).
#   5. Dispatches release-tag with draft=true and force=true (tags without CI on main; with
#      --gate, force=false: the gate that just passed vouches for the commit), waits for the tag,
#      then for publish, which collects the files in a draft that nobody else sees. When every file
#      is there and checked, verify-release.sh --publish makes it the latest release. A failed check
#      stops here, and people keep getting the version before.
#   6. Optional: with PS5UPLOAD_SMOKE_HOST=<console ip>, scripts/release/console-smoke.sh on that
#      console (PS5UPLOAD_SMOKE_BEFORE: a command run first, once v$V's Docker image is out, e.g.
#      one that updates the engine the smoke check uses). A failed smoke check exits 1.
#
# Full CI still runs on the PR and on main afterwards; it just does not hold the release. Use the
# normal path (RELEASING.md) for anything big: helper/payload changes, installs, transfers.

set -euo pipefail

V="${1:-}"
GATE=0
case "${2:-}" in
  "") ;;
  --gate) GATE=1 ;;
  *) V="" ;;
esac
if [[ ! "$V" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || [ "$#" -gt 2 ]; then
  echo "usage: scripts/release/fast-release.sh X.Y.Z [--gate]" >&2
  exit 2
fi
ROOT="$(git rev-parse --show-toplevel)"
cd "$ROOT"

step() { printf '\n== %s\n' "$*"; }
fail() { printf 'fast-release: %s\n' "$*" >&2; exit 1; }
check() { # name, command...: prints ok/FAILED, keeps the log on failure
  local name="$1"; shift
  local log; log="$(mktemp -t "fast-release-${name}.XXXXXX")"
  if timeout 900 "$@" >"$log" 2>&1; then
    echo "ok      $name"; rm -f "$log"
  else
    echo "FAILED  $name (log: $log)"; tail -20 "$log" >&2; exit 1
  fi
}

step "1. Setup"
[ "$(gh api user --jq .login)" = "phantomptr" ] || fail "gh is not on phantomptr: gh auth switch --user phantomptr"
BRANCH="$(git rev-parse --abbrev-ref HEAD)"
[ "$BRANCH" != "main" ] && [ "$BRANCH" != "HEAD" ] || fail "commit the change on a branch, not main"
if [ -n "$(git status --porcelain --untracked-files=no | grep -v '^.. third_party/' || true)" ]; then
  fail "the tree has uncommitted changes: commit them first"
fi
git fetch -q origin main --tags
git merge-base --is-ancestor origin/main HEAD || fail "the branch is behind origin/main: git rebase origin/main"
git rev-parse -q --verify "refs/tags/v$V" >/dev/null && fail "v$V already exists"
LAST="$(git tag --list 'v[0-9]*' --sort=-v:refname | head -1)"; LAST="${LAST#v}"
echo "branch $BRANCH, last release $LAST, releasing $V"

step "2. Catch up with $LAST"
if [ "$(cat VERSION)" != "$LAST" ]; then
  node scripts/update-version.js "$LAST" >/dev/null
  echo "version files synced to $LAST"
fi
if ! grep -q "^## $LAST\$" CHANGELOG.md; then
  # This branch's notes on top of the released CHANGELOG (the release renamed "Unreleased").
  NOTES="$(awk '/^## Unreleased$/{f=1;next} /^## /{if(f)exit} f' CHANGELOG.md)"
  git show "v$LAST:CHANGELOG.md" > CHANGELOG.md
  if [ -n "$(printf '%s' "$NOTES" | tr -d '[:space:]')" ] && ! printf '%s' "$NOTES" | grep -q "^## $LAST"; then
    python3 - "$LAST" "$NOTES" <<'EOF'
import sys
last, notes = sys.argv[1], sys.argv[2].strip("\n")
p = "CHANGELOG.md"; s = open(p).read()
# main may still call the last release's notes "Unreleased": keep only what is new.
head = f"## {last}\n"
released = s.split(head, 1)[1].split("\n## ", 1)[0] if head in s else ""
seen = {l.strip() for l in released.splitlines() if l.strip()}
def heading(l):
    t = l.strip()
    return t.startswith("**") and t.endswith("**") and len(t) > 4
kept = [l for l in notes.splitlines() if not l.strip() or heading(l) or l.strip() not in seen]
# A heading stays only when something new is under it.
out = []
for i, l in enumerate(kept):
    if heading(l):
        rest = kept[i + 1:]
        nxt = next((j for j, r in enumerate(rest) if heading(r)), len(rest))
        if not any(r.strip() for r in rest[:nxt]):
            continue
    out.append(l)
new = "\n".join(out).strip("\n")
if new:
    s = s.replace(head, f"## Unreleased\n\n{new}\n\n{head}", 1)
open(p, "w").write(s)
EOF
  fi
  echo "CHANGELOG.md taken from v$LAST"
fi
awk '/^## /{print; exit}' CHANGELOG.md | grep -q '^## Unreleased$' || fail "CHANGELOG.md needs this release's notes under '## Unreleased' at the top"
# The question release-tag will ask after the merge, asked now. --check: reads only (without it
# this command renames the heading in place).
node scripts/release/changelog-release.mjs "$V" --previous "$LAST" --check || fail "CHANGELOG.md is not ready for $V (above)"
if [ -n "$(git status --porcelain --untracked-files=no | grep -v '^.. third_party/' || true)" ]; then
  git add -A -- . ':!third_party'
  git commit -q -m "Catch up with v$LAST: version files and CHANGELOG"
  echo "committed the catch-up"
fi

step "3. Bare checks"
CHANGED="$(git diff --name-only origin/main...HEAD)"
has() { printf '%s\n' "$CHANGED" | grep -qE "$1"; }
check i18n node scripts/i18n-coverage.mjs
check no-ftx2 make check-no-ftx2
if has 'Cargo\.(toml|lock)$'; then
  # The lockfiles release-tag resolves after the merge, and the hub's copy of the engine's: a stale
  # one stopped 13.1.29 at the gate and again at the tag.
  for d in engine engine/fuzz client/src-tauri; do
    check "lock-${d//\//-}" cargo metadata --locked --format-version 1 --manifest-path "$d/Cargo.toml"
  done
  check lock-hub bash -c "HUB_LOCK_ONLINE=1 sh engine/crates/ps5upload-hub/deploy/refresh-lock.sh && git diff --exit-code -- engine/crates/ps5upload-hub/deploy/Cargo.lock"
fi
if has '^client/src/i18n/locales/en\.ts$'; then
  # English this branch removed or changed, still expected by a test (12.6.2 shipped a red e2e
  # spec this way: the fast path skips e2e). Seconds, not a test run.
  check old-strings-in-tests python3 - <<'EOF'
import re, subprocess, sys
diff = subprocess.run(["git", "diff", "origin/main...HEAD", "--", "client/src/i18n/locales/en.ts"],
                      capture_output=True, text=True).stdout
pat = re.compile(r'^\s*"?[\w.\-]+"?:\s*"(.*)",?\s*$')
removed = {m.group(1) for l in diff.splitlines() if l.startswith("-") and not l.startswith("---")
           for m in [pat.match(l[1:])] if m}
added = {m.group(1) for l in diff.splitlines() if l.startswith("+") and not l.startswith("+++")
         for m in [pat.match(l[1:])] if m}
gone = [v for v in removed - added if len(v) >= 16]
files = subprocess.run(["git", "ls-files", "client/e2e", "client/src"], capture_output=True, text=True).stdout.split()
tests = [f for f in files if f.startswith("client/e2e/") or re.search(r"\.test\.(ts|tsx)$", f)]
# Pieces of the old text no current string still has: a test quoting one expects the old text.
current = open("client/src/i18n/locales/en.ts", encoding="utf-8").read()
pieces = set()
for v in gone:
    for part in re.split(r"\{\w+\}", v):
        for i in range(0, max(1, len(part) - 27), 6):
            w = part[i:i + 28]
            if len(w) == 28 and w not in current:
                pieces.add(w)
bad = []
for f in tests:
    text = open(f, encoding="utf-8", errors="replace").read().replace("\\'", "'").replace("&#x27;", "'")
    # A comment expects nothing.
    text = re.sub(r"/\*.*?\*/", " ", text, flags=re.S)
    text = re.sub(r"^\s*//.*$", "", text, flags=re.M)
    hit = next((w for w in pieces if w in text), None)
    if hit:
        bad.append(f"{f}: still expects \"{hit}\"")
if bad:
    print("\n".join(bad)); sys.exit(1)
print(f"{len(gone)} changed string(s), none expected by a test")
EOF
fi
if has '^client/'; then
  # Rebuilds the pages; when they were stale the rebuilt ones are committed below and checked again.
  timeout 900 node scripts/check-embedded-pages.mjs >/dev/null 2>&1 || true
fi
pages=(engine/crates/ps5upload-engine/src/join_page.html engine/crates/ps5upload-engine/src/join_lang
  engine/crates/ps5upload-engine/src/pad_page.html site/join site/pad site/rooms site/play)
if [ -n "$(git status --porcelain -- "${pages[@]}")" ]; then
  git add -- "${pages[@]}"
  git commit -q -m "Rebuild the embedded pages"
fi
if has '^client/'; then
  check embedded-pages timeout 900 node scripts/check-embedded-pages.mjs
fi
if has '^payload/.*\.[ch]$'; then
  check rename-audit bash -c "cd engine && cargo test -q -p ps5upload-ctest --test payload_cutover"
fi
if has '\.rs$'; then
  check engine-fmt bash -c "cd engine && cargo fmt --all --check"
fi
if has '^client/'; then
  check client-typecheck bash -c "cd client && npm run typecheck"
  check client-lint bash -c "cd client && npm run lint"
fi
# New or changed tests, ~20 runs each (quiet, CPUs busy, slowed down), C under ASan + UBSan: a timing test
# that passes here once and then fails CI's slower runners (13.0.22's gate failed four times so)
# fails here instead. Minutes per test set at most (STRESS_BUDGET, seconds); STRESS=0 skips it.
if has '^payload/tests/.*\.c$|\.rs$|^client/.*\.test\.tsx?$'; then
  if [ "${STRESS:-1}" = 0 ]; then
    echo "skipped stress-new-tests (STRESS=0)"
  else
    log="$(mktemp -t fast-release-stress.XXXXXX)"
    if timeout 3600 node scripts/stress-new-tests.mjs >"$log" 2>&1; then
      echo "ok      stress-new-tests"; rm -f "$log"
    else
      echo "FAILED  stress-new-tests (log: $log)"; sed -n '/^== Stress result/,$p' "$log" >&2; exit 1
    fi
  fi
fi

step "4. PR and merge"
git push -q -u origin "$BRANCH"
PR="$(gh pr list --head "$BRANCH" --state open --json number --jq '.[0].number')"
if [ -z "$PR" ]; then
  BODY="$(mktemp -t fast-release-body.XXXXXX)"
  trap 'rm -f "$BODY"' EXIT
  {
    if [ "$GATE" = 1 ]; then
      echo "Fast release v$V (scripts/release/fast-release.sh --gate): bare checks, merged once the PR gate passed."
    else
      echo "Fast release v$V (scripts/release/fast-release.sh): bare checks only, merged without waiting for CI."
    fi
    echo
    awk '/^## Unreleased$/{f=1;next} /^## /{if(f)exit} f' CHANGELOG.md
  } > "$BODY"
  gh pr create --base main --head "$BRANCH" --title "Release v$V" --body-file "$BODY" >/dev/null
  rm -f "$BODY"
  PR="$(gh pr list --head "$BRANCH" --state open --json number --jq '.[0].number')"
fi
# GitHub can show the pull request at its old commit for a while after a push: the gate would then
# be waited for on a commit that is no longer the one to merge (14.0.3).
HEAD_SHA="$(git rev-parse HEAD)"
PR_SHA=
for _ in $(seq 1 30); do
  PR_SHA="$(gh pr view "$PR" --json headRefOid --jq .headRefOid || true)"
  [ "$PR_SHA" = "$HEAD_SHA" ] && break
  sleep 5
done
[ "$PR_SHA" = "$HEAD_SHA" ] || fail "PR #$PR is still at ${PR_SHA:-an unknown commit}, not at $HEAD_SHA: nothing was merged"
if [ "$GATE" = 1 ]; then
  # Waits for the gate and merges only on a pass; its exit status is the verdict (no pipe here).
  scripts/release/merge-when-green.sh "$PR" || fail "PR #$PR was not merged: nothing was tagged"
  FORCE=false
else
  gh pr merge "$PR" --squash --admin >/dev/null
  FORCE=true
fi
echo "PR #$PR merged"

step "5. Tag v$V and publish it as the latest release"
# This dispatch's own run, never the newest run that happens to be listed: a run not registered
# yet left the previous release's (finished, green) run as the newest, and "tagged" was printed
# for a tag that a failing release-tag never made. Run ids only grow, so a run newer than the
# newest before the dispatch is this one; gh also prints the new run's URL when GitHub gives it.
BEFORE="$(gh run list --workflow release-tag.yml --limit 1 --json databaseId --jq '.[0].databaseId // 0')"
[[ "$BEFORE" =~ ^[0-9]+$ ]] || fail "could not read the release-tag runs"
DISPATCH="$(gh workflow run release-tag.yml --ref main -f version="$V" -f draft=true -f force="$FORCE" 2>&1)" \
  || fail "could not dispatch release-tag: $DISPATCH"
TAG_RUN="$(grep -oE '/actions/runs/[0-9]+' <<<"$DISPATCH" | head -n 1 | sed 's#.*/##' || true)"
for _ in $(seq 1 30); do
  [ -n "$TAG_RUN" ] && break
  sleep 5
  TAG_RUN="$(gh run list --workflow release-tag.yml --limit 5 --json databaseId \
    --jq "[.[] | select(.databaseId > $BEFORE)] | min_by(.databaseId) | .databaseId // empty" || true)"
done
[ -n "$TAG_RUN" ] || fail "no release-tag run appeared for the dispatch: gh run list --workflow release-tag.yml"
echo "release-tag run $TAG_RUN"
gh run watch "$TAG_RUN" --exit-status --interval 15 >/dev/null || fail "release-tag failed: gh run view $TAG_RUN --log-failed"
echo "tagged v$V"
PUB=""
for _ in $(seq 1 30); do
  PUB="$(gh run list --workflow publish.yml --limit 5 --json databaseId,headBranch \
    --jq "[.[] | select(.headBranch==\"v$V\")][0].databaseId // empty")"
  [ -n "$PUB" ] && break
  sleep 10
done
[ -n "$PUB" ] || fail "no publish run for v$V appeared"
echo "publish run $PUB (about 25 minutes)"
gh run watch "$PUB" --exit-status --interval 60 >/dev/null || fail "publish failed: gh run view $PUB --log-failed"
# A phone app whose build failed is built again by publish itself (up to 3 attempts) and added, but
# only while the release is a draft: wait for it.
for try in 1 2 3; do
  FILES="$(scripts/release/verify-release.sh "v$V" 2>&1)" || { echo "$FILES"; fail "v$V is not whole (above): it stays a draft"; }
  MISSING="$(grep '^warn  missing' <<<"$FILES" || true)"
  [ -n "$MISSING" ] || break
  echo "$MISSING"
  [ "$try" -lt 3 ] || fail "v$V stays a draft: the files above are still missing. To go without them: scripts/release/verify-release.sh v$V --publish"
  sleep "${FAST_RELEASE_RETRY_WAIT:-180}"
  gh run watch "$PUB" --interval 60 >/dev/null || true
done
scripts/release/verify-release.sh "v$V" --publish \
  || fail "v$V stays a draft: fix what is named above, then scripts/release/verify-release.sh v$V --publish"
SMOKE=""
if [ -n "${PS5UPLOAD_SMOKE_HOST:-}" ]; then
  # Optional: the release on a real console (scripts/release/console-smoke.sh). The engine it uses
  # must run v$V: PS5UPLOAD_SMOKE_BEFORE, when set, is run first (e.g. a script that updates a
  # Docker engine), after the docker-engine workflow has published v$V's image.
  step "6. Console smoke on $PS5UPLOAD_SMOKE_HOST"
  if [ -n "${PS5UPLOAD_SMOKE_BEFORE:-}" ]; then
    IMG=""
    for _ in $(seq 1 60); do
      IMG="$(gh run list --workflow docker-engine.yml --limit 10 --json databaseId,headBranch,event \
        --jq "[.[] | select(.headBranch==\"v$V\" and .event!=\"release\")][0].databaseId // empty")"
      [ -n "$IMG" ] && break
      sleep 10
    done
    if [ -n "$IMG" ] && gh run watch "$IMG" --exit-status --interval 30 >/dev/null; then
      bash -c "$PS5UPLOAD_SMOKE_BEFORE" || SMOKE="the PS5UPLOAD_SMOKE_BEFORE command failed"
    else
      SMOKE="the docker-engine image for v$V was not published"
    fi
  fi
  if [ -z "$SMOKE" ]; then
    scripts/release/console-smoke.sh "$PS5UPLOAD_SMOKE_HOST" "$V" || SMOKE="console-smoke failed (above)"
  fi
fi
git switch -q main && git pull -q --ff-only || true
echo
echo "v$V is out: https://github.com/phantomptr/ps5upload/releases/tag/v$V"
if [ -n "$SMOKE" ]; then
  echo "Console smoke on $PS5UPLOAD_SMOKE_HOST: FAILED ($SMOKE). It is the latest release: fix it and cut the next version." >&2
  exit 1
fi
if [ -n "${PS5UPLOAD_SMOKE_HOST:-}" ]; then
  echo "Console smoke on $PS5UPLOAD_SMOKE_HOST passed."
fi
