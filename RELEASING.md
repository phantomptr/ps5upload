# Releasing

A release is one batch PR and one workflow run. There is no version-bump PR: the version comes
from the input to `release-tag`, which tags a bump commit that never goes to `main`.

## Fast release (a small change, now)

For a small, low-risk change (wording, docs, a UI tweak) that should go out without waiting for
CI: commit it on a branch with its notes under `## Unreleased` in CHANGELOG.md, then

```sh
make fast-release V=12.6.2      # or scripts/release/fast-release.sh 12.6.2
```

It catches the branch up with the last release (§5) if nobody did, runs bare checks on what the
branch changed (i18n coverage, no old-protocol names or ports (make check-no-ftx2), the embedded guest/pad pages, the C rename audit,
engine fmt, client typecheck and lint), merges the PR with `--admin` at once, dispatches
`release-tag` with `force=true`, waits for publish, checks every file in the draft and makes it the
latest release (`verify-release.sh --publish`). If a check fails, it stays a draft. CI still runs on the PR and
on `main`; it just doesn't hold the release. Anything touching the helper, installs or transfers
takes the normal path above.

`scripts/release/fast-release.sh 12.6.2 --gate` (`make fast-release V=12.6.2 GATE=1`) is the
same run with the PR gate in it: the merge goes through `merge-when-green.sh` (§1), so nothing is
merged or tagged unless the gate passed, and `release-tag` runs without `force`.

## Stress gate (new and changed tests)

A timing test can pass on a fast Mac and then fail CI's slower, sanitized runners. 13.0.22's PR
gate failed four times that way in one day: the SMB copy thread count, two Stream & Install relay
self-tests (truncation, read-ahead misses) and the AVA1 read-back pacing test. Before a release,
run every test the branch added or changed many times instead of once:

```sh
make stress-new-tests                     # node scripts/stress-new-tests.mjs
node scripts/stress-new-tests.mjs --list  # only what it would run
node scripts/stress-new-tests.mjs --files payload/tests/stream_relay_selftest.c --runs 40
```

It compares with `origin/main` (`--base` to change that) and picks:

- payload self-tests (`payload/tests/*.c`): the exact build and run commands `make test-payload`
  has for that file, read from a dry run of the Makefile, built with ASan + UBSan;
- Rust: a changed `tests/<name>.rs` runs that test binary; a changed `src/**.rs` runs its
  module's tests when the change reaches the test code. `cargo nextest` with `--retries 0`;
  on Linux `ps5upload-ctest` is built sanitized like the CI job (`AVA1_CTEST_SANITIZE=1`);
- vitest files (`client/**/*.test.ts(x)`).

Each test runs 20 times (`--runs`), split over three conditions (`--load quiet,busy,slow`):
quiet; **busy**, with one busy loop per CPU beside it; and **slow**, alone but run like a small,
slow CI runner: on macOS at background QoS (`taskpolicy -b`: efficiency cores only, throttled
I/O, coalesced timers), on Linux on two CPUs at nice 10. Busy loops alone barely slow a test on a
many-core Mac: the relay read-ahead test that failed CI with 23 misses had 2-4 under 30 of them,
and 26-44 at background QoS. Never both at once: that starves a test until its requests time
out, which says nothing about CI. The script starts the busy loops itself and stops them by PID. Each test set stops at
10 minutes (`--budget`, seconds); rounds cut off by the budget are noted, never failed. The
report lists every test with its failures per condition. A test that failed some runs is
**FLAKY**, one that failed all of them **FAILS**, and either ends the gate with exit 1. The first
failing output of each test is kept in a temp folder named in the report.

Where it runs:

- `make release-check` runs it last (after `test-payload`, so its load slows nothing else).
- `fast-release.sh` runs it in its bare checks when the branch touches a test (`STRESS=0` skips
  it; `STRESS_BUDGET` sets the budget).
- CI: the `stress new and changed tests` job (four machines: C, Rust in two parts, client) runs on a PR whose diff can hold a test (lane
  `new_tests`), on macOS when a payload self-test changed (where `make test-payload` runs them),
  else on Linux, with an 8-minute budget a set. It is part of `PR gate`.

It caught all four of 13.0.22's tests in their versions from before their fixes, and passes them
as they are on `main` (proof in the PR that added it).

## 1. The batch PR

- Put the release's changes in one PR.
- Write the CHANGELOG entry in the same PR under `## Unreleased`, at the top of
  `CHANGELOG.md` (above the last release's `## X.Y.Z`, with the usual `---` between sections).
  Do not edit `VERSION` or the version files.
- Check that `release-tag` will accept the CHANGELOG, from the PR's branch. `--check` reads
  only; without it the same command rewrites `CHANGELOG.md` in place (it is what `release-tag`
  runs to rename the heading), so never run it bare in a checkout:

  ```sh
  node scripts/release/changelog-release.mjs 12.1.0 --previous 12.0.0 --check
  ```

- Wait for `PR gate` and merge, in one command. `PR gate` is the only check that matters for
  merging. CodeQL runs beside it and reports to the Security tab, but nothing waits for it.

  ```sh
  scripts/release/merge-when-green.sh <n>
  ```

  It waits for the gate and squash-merges with the admin bypass only when the gate passed, for
  the commit it checked. When the gate fails on something outside the change (no runner, apt
  mirrors, the payload wait, a simulator crash, a Playwright flaky-only result) it re-runs the
  failed jobs once and waits again; a real failure, or a second failure, ends it with
  `NOT MERGED` and a non-zero exit. `--no-merge` stops after the verdict.

  Do not put the wait and the merge together by hand. `gh pr merge --admin` does not look at
  any check, and a pipe hides the wait's exit status: `wait-pr-gate.sh <n> | tail -3 && gh pr
  merge <n> --squash --admin` merged a release PR whose gate had failed, because `&&` saw
  `tail` succeed. `wait-pr-gate.sh` alone is for watching a PR you are not about to merge.

## 2. Tag it

```sh
gh workflow run release-tag.yml --ref main -f version=12.1.0
```

Its files are collected in a draft that nobody else sees, and it goes out in step 4: there are no
pre-releases. So try everything before: the local gates, and a trial build where a real installer is needed
(`gh workflow run publish.yml --ref <branch> -f tag=trial -f trial=true`; it publishes nothing).
A fault found afterwards means a new patch version.

`release-tag`:

1. Checks that `12.1.0` is X.Y.Z, newer than every tag, and not already tagged.
2. Runs `node scripts/update-version.js 12.1.0` and renames `## Unreleased` to `## 12.1.0`
   (`scripts/release/changelog-release.mjs`). It refuses if `main` has not caught up with the
   last release (see step 5).
3. Checks that only version files and `CHANGELOG.md` changed and that both Cargo lockfiles
   still resolve with `--locked`.
4. Waits for `ci` on the `main` commit it builds on. It does not wait when that commit's tree is
   the tree of the merged PR's head, the PR was up to date with `main`, and the PR's `ci`
   passed (`.github/scripts/release-ci-verdict.mjs`). If the PR's change turned every lane on
   (a batch PR always does: it syncs `VERSION` and the lockfiles), that is enough on its own;
   otherwise the previous `main` commit must have passed too. After an up-to-date batch PR, the
   wait is immediate. In an emergency, `-f force=true` skips the wait.
5. Commits `12.1.0` as `github-actions[bot]`, tags it `v12.1.0`, and pushes only the tag. The
   main ruleset lets only an admin update `main`, so the bump commit lives on the tag.
6. Dispatches `publish` and `docker-engine` at the tag. Both build the tagged commit, so the
   app, the engine, `latest.json` and the images all say `12.1.0`.
7. Cancels a `release-cache` run that is still going on `main`. The merge started it, and it
   would hold two macOS and two Linux runners that `publish` needs.

## 3. Watch

```sh
gh run list --workflow publish.yml --limit 1
gh run list --workflow docker-engine.yml --limit 1
gh run watch <id>
```

`publish` took 31 minutes for v12.6.3 when it had the runners to itself, and 37 to 45 minutes
when it started while `ci`, CodeQL and `release-cache` were still running for the merge. The
changes of 2026-11-17 should bring the first case to about 25 minutes. A failed `publish` run
re-runs its failed jobs up to twice (its `retry-failed` job, through `rerun-failed`).

If it still ends failed, read why before anything else:
`node scripts/release/gate-failures.mjs <run id>` says, job by job, whether the failure came from
outside the release (runner, apt mirror, payload wait, simulator) or from the build. A tag cannot
be moved, but an unpublished one is not lost:

- The apt steps run `main`'s `scripts/ci-apt.sh`, not the tag's (`scripts/ci-apt-latest.sh`),
  so a mirror fix merged to `main` reaches the tag's next attempt: `gh run rerun <id> --failed`.
- For a fix in the workflow itself, dispatch `publish` from `main` for the existing tag. The
  workflow file is then `main`'s, and every job still checks out and builds the tag:
  `gh workflow run publish.yml --ref main -f tag=v12.1.0`.

What runs where, in `publish`:

**Trial build.** After a change to the toolchains or the workflow, build every platform from a branch
without publishing: `gh workflow run publish.yml --ref <branch> -f tag=trial -f trial=true`. It builds and
scans what a release would, and stops before `create-release`.

| Job | Runner | Time (v12.6.3) | Notes |
| --- | --- | --- | --- |
| build-payload | ubuntu-24.04 | 4 min | The PS5 payload and the converter. Every other build starts at the same time and waits for its ELFs only where it needs them. |
| build-client (6 legs) | macOS 15 (x2), Ubuntu x64 and arm64, Windows x64 and arm64 | 17-25 min | The engine sidecar, then the Tauri app. The desktop app's dependencies start compiling before the payload wait. Windows is last: it has no compile cache, because sccache breaks on Windows with Rust 1.100. |
| build-android | ubuntu-24.04 | 20 min | Not a gate. |
| build-ios | xcode-27 (macOS) | 19 min | Not a gate. |
| virus-scan | ubuntu-24.04 | Ends about 1 min after the last build | Scans each build's files with ClamAV as they are uploaded, and gives create-release the hashes of the files that scanned clean. |
| create-release | ubuntu-24.04 | about 2 min after the last build | Scans any file that virus-scan did not cover, then makes the manifests, the attestations and the release. Before the change this was 6 min, with 4.5 min of it scanning. |

The repository has free runners: 20 Linux or Windows jobs and 5 macOS jobs can run at once.
`publish` uses three of the macOS slots, and the `ci` run for the merge uses four, so a release
cut right after a merge can wait for macOS runners.

`release-cache` runs on `main` and fills the compile cache that `publish` reads. When it
finished before the release, `publish` had 45-68 % Rust cache hits. When the two ran at the same
time, it had 0-20 %. It has no Windows legs, because sccache is off on Windows.

## 4. Verify

```sh
scripts/release/verify-release.sh v12.1.0            # every asset there, none empty, each the one publish.yml attested
scripts/release/verify-release.sh v12.1.0 --publish  # the same, then the draft becomes the latest release
```

`--publish` also moves the images' `:latest` and starts the website deploy. A file missing or wrong:
the release stays a draft, and people keep getting the version before.

The Mac `.dmg` must have no licence agreement, because the updater mounts it with nobody there
to accept one:

```sh
gh release download v12.1.0 -p '*.dmg' -D /tmp/rel
hdiutil imageinfo /tmp/rel/*.dmg | grep 'Software License Agreement'   # -> false
dev="$(hdiutil attach -nobrowse -readonly /tmp/rel/*.dmg | awk 'NR==1 {print $1}')"   # no prompt
hdiutil detach "$dev"
```

`latest.json` should have the right version and 15 platforms, each with a `sha256`:

```sh
gh release download v12.1.0 -p latest.json -O - \
  | jq '{version, assets: (.assets | length), sha256: (.sha256 | length)}'
# -> {"version": "12.1.0", "assets": 15, "sha256": 15}
```

Then a short smoke check on a real console, through an engine that runs the new version
(the owner's Docker engine on `127.0.0.1:19200` by default; update it first):

```sh
scripts/release/console-smoke.sh 192.168.1.50 12.1.0    # make console-smoke HOST=... V=12.1.0
```

It sends the bundled helper and waits until the console runs it, reads engine and helper
status, uploads a 10 MiB file and a folder of small files to `/data/ps5upload-smoke/` with the
read-back on and checks each file's size and CRC32 on the console, then deletes the folder. It
checks that Minion answers (its page and two read-only API routes when its LAN access is on; with
LAN access off, that its port listens on the console, through the engine; the setting is never
changed), that the PS5Upload Play status route answers, and that the console's log has no crash
signature for the run (a helper fatal signal, a process killed by a crash signal, a kernel
panic). With `PS5UPLOAD_SMOKE_PKG=<a small known-good PS5 .pkg>` it also streams and installs that
package (never launched; a PS4 package is refused, never sent). It never uses rest mode, launches
nothing, writes no registry and changes no setting. It prints PASS or FAIL per check and overall.

It runs under the console lock when `PS5UPLOAD_SMOKE_LOCK` names a lock command (`<cmd> acquire
<name> <minutes> <note>`, `<cmd> release <name>`; it waits up to `PS5UPLOAD_SMOKE_LOCK_WAIT`
minutes for a held lock). `PS5UPLOAD_SMOKE_ENGINE` and `PS5UPLOAD_SMOKE_CONTAINER` point it at
another engine (an engine on this machine: `PS5UPLOAD_SMOKE_CONTAINER=`). With a Docker engine
the upload sources are written into a folder this machine shares with the container (a bind
mount) and removed afterwards.

`fast-release.sh` runs it as its last step when `PS5UPLOAD_SMOKE_HOST=<console ip>` is set
(`PS5UPLOAD_SMOKE_BEFORE=<command>`: run first, once the version's Docker image is published, e.g.
to update the engine), and exits 1 when it fails.

## 5. After a release: catch `main` up

`main` still has the old version files and calls the released notes `## Unreleased`. The next
batch PR fixes that before it adds anything:

```sh
node scripts/update-version.js 12.1.0
git checkout v12.1.0 -- CHANGELOG.md   # if nothing was added under Unreleased since the release
```

If something was added since the release, rename the released part to `## 12.1.0` by hand
instead. New entries then go under a new `## Unreleased`. Until this is done, `release-tag`
refuses the next version, so the old notes cannot ship twice.

`scripts/release.sh` (tag from a local clone) still works for the owner. It pushes to `main`
through the admin bypass.

## Merge queue (not on yet)

`ci` already runs on `merge_group`, so turning the queue on needs no workflow change. Edit the
`main` ruleset and add:

- **Require merge queue**: squash, and
- **Require status checks to pass** with the single check `PR gate`.

Do not make any CodeQL check required. CodeQL does not run for queue entries or for PRs without
code, so a required CodeQL check would wait forever. `gh pr merge --admin` still merges outside
the queue.

## How CI picks jobs

On a PR or queue entry, the `changes` job maps the changed paths to lanes
(`.github/scripts/ci-changes.mjs`):

| Lane | Jobs | Changed paths |
| --- | --- | --- |
| engine | rust (engine workspace), rust tests, go live, engine targets, ava1 | `engine/**`, `tailnet/**`, `payload/include/**`, API/AUTOMATION/MCP.md |
| hub | rust hub, only when the engine lane is off | `engine/crates/ps5upload-hub/**` |
| ctest | payload C over AVA1, sanitized ctest (2 shards each) | `payload/**`, core, ava1, ctest crates |
| payload | payload ELF, host self-tests | `payload/**`, `tailnet/**`, `client/**` (console page) |
| client | client (ts + vite), client browser tests (Playwright, 3 shards) | `client/**` (src-tauri too), engine sources, `site/join`, `site/pad` |
| docs | docs: the vitest files that read the FAQ and changelog, and `e2e/bundled-docs.spec.ts`; only when the client lane is off | `CHANGELOG.md`, `FAQ.md` |
| desktop, android | rust desktop, android | `client/src-tauri/**`, engine, `tailnet/**` (android also `client/**`) |
| scripts | repo scripts on macOS and Windows | `scripts/**`, any `.js/.mjs/.sh/.py/.ps1` |
| new_tests | stress new and changed tests (only on a PR; off on `main` and for an unreadable diff) | `payload/tests/*.c`, `engine/crates/*/{src,tests}/**.rs`, `client/**/*.test.ts(x)` |

These always run: `changes`, `version sync`, `security scan`, `repo scripts` (Ubuntu) and
`PR gate`.

These run every lane: workflows, `.github/scripts`, lockfiles, `package.json`, `Makefile`,
`VERSION`, submodules, `protocol/**`, and any path without a rule.

A docs-only change (`*.md`, `site/**`, issue templates) runs only the jobs that always run.
The exceptions are Markdown that the app or engine reads. `CHANGELOG.md` and `FAQ.md` run the
small `docs` job: only the tests that read them. A PR that also changes client code runs the
full client lane instead, which includes those tests. `API.md`, `AUTOMATION.md` and `MCP.md`
are built into the engine.

Pushes to `main` and manual runs always run every lane. `PR gate` fails if a job whose lane
was on did not succeed, if a job was skipped while its lane was on, or if it finds a job it
does not know.

Outside the lanes:

- Coverage reports run nightly (the `ci` workflow's schedule) and on a manual run, not on every
  push to `main`. The nightly run makes the reports and runs nothing else; the release check
  (`release-ci-verdict.mjs`) ignores it.
- CodeQL analyses Rust on a PR only when the PR changes `*.rs`, a `Cargo.toml`/`Cargo.lock`,
  the CodeQL config or its workflow. Pushes to `main`, the weekly run and manual runs analyse
  all four languages.
- The Docker image smoke-check (`docker-engine.yml`: verify, both images) runs on every push to
  `main`, nightly, and on a manual run with no tag. On a PR it runs only when the Dockerfiles,
  their `.dockerignore`, `scripts/docker-smoke.sh`, the workflow or the engine's Cargo
  manifests change. Tag pushes and tagged dispatches publish exactly as before.

## CI caches

GitHub keeps 10 GiB of Actions cache for the repository and drops the least recently used
entries above that. Until 12.6.4 every push to `main` saved a new set of `ci` caches (the key
held the run id: Android ~1.8 GB, desktop 3 x ~1 GB, the test legs 1.3-3.3 GB), which pushed
out everything else within hours, so `release-cache`'s compile cache rarely reached `publish`.

The rules now:

- A cache key names what the cache holds, never the run. Cargo caches:
  `<OS>-<job>-rust<version>-<commit>-<deps>`, where `<deps>` hashes only the registry and git
  crates in `Cargo.lock` (`.github/scripts/cargo-cache.mjs key`), so a release's version bump
  keeps the key. Gradle: the `@tauri-apps/cli` version. The converter image: its Dockerfile and
  SDK pin. `restore-keys` fall back to the same compiler with other dependencies, never to an
  older compiler (those objects are useless and would only grow the cache).
- Only a push to `main` saves, and only when the exact key missed. PRs, the merge queue and tag
  runs restore and save nothing (a tag's or PR's cache is visible to that ref alone).
  `release-cache` saves the registry and, through sccache, the release build's objects, from
  `main` only. BuildKit's `type=gha` cache in `docker-engine` is written from `main` only.
- Before a save, `cargo-cache.mjs prune` removes our own crates' build output (test binaries
  included) and `target/tmp`. Cargo rebuilds path crates on every CI run anyway, so the cache
  holds dependencies only.
- `rust-ctest` and the sanitizer job save from shard 1 only.

See the pool with:

```sh
gh api repos/phantomptr/ps5upload/actions/cache/usage
gh cache list --limit 200 --sort size_in_bytes
```

One-time clean-up after this change is on `main`: delete the old run-keyed and lockfile-hash
entries (they can no longer be hit by an exact key and only hold space). The filter keeps
sccache, Node, BuildKit and the converter image:

```sh
gh cache list --limit 5000 --json id,key \
  --jq '.[] | select((.key | test("^(Linux|macOS|Windows)-.*-[0-9a-f]{64}(-[0-9]+)?$"))
                     and (.key | test("convert-toolchain") | not)) | .id' \
  | xargs -n1 gh cache delete
```

Dropping every entry (`gh cache delete --all`) also works; the next push to `main` and the next
`release-cache` run fill it again.

## Rust toolchain

`rust-toolchain.toml` (repository root) pins the Rust that CI, the release builds and a local
rustup build use, so a new stable's clippy lints never fail every PR at once. Bump it on purpose,
in its own PR:

1. Set `channel` in `rust-toolchain.toml` to the new release (an exact version, like `1.101.0`).
2. Set the same version as `toolchain:` in every `dtolnay/rust-toolchain` step in
   `.github/workflows` (`node scripts/check-rust-toolchain.mjs`, also `make rust-toolchain-check`,
   lists any step that differs).
3. Move the `rust:` Docker images (`engine/Dockerfile`,
   `engine/crates/ps5upload-hub/Dockerfile`, `payload/convert/Dockerfile` with its
   `RUSTUP_TOOLCHAIN`) to the same minor release, with their digests. The check allows the image's
   patch release to differ, so a Dependabot patch bump of the images still passes; a new minor
   release from Dependabot fails until this file moves with it.
4. Run `cargo clippy --all-targets -- -D warnings` in `engine/`, `client/src-tauri/` and
   `apps/play/rtc/` and fix the new lints in the same PR.

The version-sync job in engine-ci runs the check on every PR. Fuzzing (`cargo +nightly`) and the
PS5Upload Play build (`PLAY_RUST_TOOLCHAIN`) keep their own nightly. `third_party/ava1` builds
with the pin here; its own repository tests its minimum Rust.

## The mirror on SourceForge

When GitHub doesn't answer, the app can take an update from a mirror (`update_sources.rs`). It
believes a mirror only with `latest.json.sig`, a signature over the exact `latest.json` by a key in
its `PUBLIC_KEYS`. With that list empty there are no mirrors, and Settings doesn't show
**Update from**.

Once, to turn it on:

```sh
install -d -m 700 ~/.config/ps5upload
(umask 077; openssl genpkey -algorithm ed25519 -out ~/.config/ps5upload/update-signing.key)
gh secret set UPDATE_SIGNING_KEY < ~/.config/ps5upload/update-signing.key
node scripts/release/sign-manifest.mjs public-key ~/.config/ps5upload/update-signing.key
```

The last line prints the public key: it goes into `PUBLIC_KEYS` as a string, with a line in the
changelog and the FAQ, in the release that is to use the mirror.

After each release:

```sh
scripts/release/mirror-sourceforge.sh v14.1.0 --dry-run   # checks everything, sends nothing
scripts/release/mirror-sourceforge.sh v14.1.0
```

It refuses a release that isn't out, isn't signed by a key in this checkout's app, or is older
than the mirror's.

The app checks the same signature on GitHub's own `latest.json`. So without the secret, or with a key
that is not in `PUBLIC_KEYS`, publish fails before it makes a release, and `verify-release.sh` does
not publish one without `latest.json.sig`. If the key is lost, installed apps can't update
themselves any more, from anywhere: keep a copy of it.

To change the key: put the new public key beside the old one, release, and set the secret to the new
key only when most people have that release.

## The release environment

The publish jobs that sign (`build-client`, `build-android`, `create-release`) run in the GitHub
environment `release`, trial builds in `release-trial`. GitHub makes both by itself, without rules.
They protect the signing keys only after this, once, by an admin (Settings > Environments):

1. `release` > Deployment branches and tags > Selected: tags `v*`. A required reviewer is optional;
   it holds every release until someone approves it.
2. Put the secrets in `release`: `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`,
   `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`, the `AZURE_*` six, `MACOS_SIGNING_P12_BASE64`,
   `MACOS_SIGNING_P12_PASSWORD` and `UPDATE_SIGNING_KEY`.
3. Publish a release and check that it is signed. Then delete the repository secrets of the same
   names: until then any workflow on any branch can still read them.

Trial builds are then unsigned.

## Gradle checksums (Android)

`client/src-tauri/android-gradle/` has the SHA-256 of Gradle and of every package the Android build
downloads. `scripts/release/android-postinit-patch.sh` puts them into the generated project, and a
file that changed under the same version stops the build. They belong to one version of Tauri and
its plugins (`made-for.json`): after an update of those, the APK is built without the checks and the
job shows a warning that names what changed. In a release, a package that has no stored checksum
doesn't cost the APK either: after a failed try, `publish.yml` lets such packages through, with a
warning (`relax`). A package whose checksum is wrong stops every try.

To make them again, on Linux x64 with the Android SDK and a JDK 25:

```sh
make android-init android-build
JAVA_HOME=... ANDROID_HOME=... NDK_HOME=... node scripts/release/android-gradle-checksums.mjs write
```

and commit the folder in the same PR. It downloads everything again (about 1.5 GB in the temporary
folder, removed afterwards).

## Nightly flake report

`flake-hunter.yml` runs nightly and repeats the timing-sensitive tests: the hub, `join_net` and
`server_out`, the tailnet node self-test, and `agent_mcp`. It runs each set 10 times on one Linux
runner and posts failures to the open issue "Nightly flake report". It never gates anything.
