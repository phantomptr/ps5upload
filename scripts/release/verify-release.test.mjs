// scripts/release/verify-release.sh against a fake `gh`: a release passes only when every asset is
// there and has the SHA-256 its build attestation names.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import nodeTest from "node:test";

// The fake `gh` is a bash script on PATH, which Windows would not start (as merge-when-green.test.mjs).
const test =
  process.platform === "win32"
    ? (name, fn) => nodeTest(name, { skip: "needs a POSIX shell's fake gh" }, fn)
    : nodeTest;

const script = path.join(import.meta.dirname, "verify-release.sh");
const TAG = "v999.0.0"; // no such tag here, so the expected list is this checkout's

const FAKE_GH = `#!/usr/bin/env bash
S="$FAKE_STATE"
echo "gh $*" >> "$S/calls.log"
case "$1 $2" in
  "release view") cat "$S/release.json" ;;
  "repo view") echo "o/r" ;;
  "release download")
    while [ $# -gt 0 ]; do
      case "$1" in --pattern) name="$2" ;; --dir) dir="$2" ;; esac; shift
    done
    cp "$S/$name" "$dir/$name" ;;
  "attestation verify") cat "$S/attestation.json" 2>/dev/null || { echo "no attestations found" >&2; exit 1; } ;;
  "release edit" | "workflow run") ;;
  "api repos/{owner}/{repo}/releases/latest") echo "v998.0.0" ;;
  *) echo "fake gh: unexpected $*" >&2; exit 1 ;;
esac
`;

const sha = (i) => i.toString(16).padStart(64, "0");

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const MANIFEST = "{}\n";
const signature = (text) => sign(null, Buffer.from(text), privateKey).toString("base64");

/** Runs the script on `assets` ([{name, size, digest}]) and `subjects` (null: no attestation). */
function run(assets, subjects, args = [], sig = signature(MANIFEST), release = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verify-release-"));
  try {
    fs.writeFileSync(path.join(dir, "gh"), FAKE_GH, { mode: 0o755 });
    fs.writeFileSync(
      path.join(dir, "release.json"),
      JSON.stringify({ isPrerelease: false, isDraft: true, ...release, url: "https://example.invalid", assets }),
    );
    fs.writeFileSync(path.join(dir, "latest.json"), MANIFEST);
    fs.writeFileSync(path.join(dir, "latest.json.sig"), sig);
    const key = publicKey.export({ type: "spki", format: "der" }).subarray(12).toString("base64");
    fs.writeFileSync(path.join(dir, "keys.rs"), `const PUBLIC_KEYS: &[&str] = &["${key}"];`);
    if (subjects) {
      fs.writeFileSync(
        path.join(dir, "attestation.json"),
        JSON.stringify([{ verificationResult: { statement: { subject: subjects } } }]),
      );
    }
    const r = spawnSync("bash", [script, TAG, ...args], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, FAKE_STATE: dir, UPDATE_KEYS_SOURCE: path.join(dir, "keys.rs") },
    });
    return { code: r.status, out: r.stdout + r.stderr, calls: fs.readFileSync(path.join(dir, "calls.log"), "utf8") };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Every asset the script asks for, read from what it says about a release that has none. */
function complete() {
  const names = [...run([], null).out.matchAll(/missing(?: \(optional\))?: (.+)/g)].map((m) => m[1]);
  assert.ok(names.length > 25 && names.includes("latest.json"), names.join("\n"));
  return names.map((name, i) => ({ name, size: 300 * 1024 * 1024, digest: `sha256:${sha(i + 1)}` }));
}
const attest = (assets) => assets.map((a) => ({ name: a.name, digest: { sha256: a.digest.slice(7) } }));

test("a complete release whose files are the attested ones passes in the draft and can be published", () => {
  const assets = complete();
  const r = run(assets, attest(assets), ["--publish"]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, new RegExp(`${assets.length} assets have the SHA-256 that publish.yml attested`));
  assert.match(r.calls, /attestation verify \S+\/latest\.json --repo o\/r --signer-workflow o\/r\/\.github\/workflows\/publish\.yml/);
  assert.match(r.calls, /release edit v999\.0\.0 --draft=false --latest/);
});

test("a file replaced after the build fails, by name, and is not published", () => {
  const assets = complete();
  const subjects = attest(assets);
  const changed = assets.find((a) => a.name.endsWith("win-x64-setup.exe"));
  changed.digest = `sha256:${sha(0xbad)}`;
  const r = run(assets, subjects, ["--publish"]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, new RegExp(`FAIL  not the file publish\\.yml attested .*${changed.name}`));
  assert.doesNotMatch(r.calls, /release edit/);
});

test("a file under another attested file's name fails", () => {
  const assets = complete();
  const subjects = attest(assets);
  [assets[0].digest, assets[1].digest] = [assets[1].digest, assets[0].digest];
  const r = run(assets, subjects);
  assert.equal(r.code, 1);
  assert.equal(r.out.match(/FAIL {2}not the file/g).length, 2, r.out);
});

test("an extra file nobody attested fails, and so does one without a SHA-256", () => {
  const assets = complete();
  const subjects = attest(assets);
  const extra = { name: "extra.zip", size: 1, digest: `sha256:${sha(0xbad)}` };
  assert.match(run([...assets, extra], subjects).out, /FAIL {2}not the file .*extra\.zip/);
  assets[3].digest = null;
  const r = run(assets, subjects);
  assert.equal(r.code, 1);
  assert.match(r.out, /FAIL {2}GitHub gives no SHA-256 for: /);
});

test("a release without latest.json.sig, or with a wrong one, is not published", () => {
  const assets = complete();
  assert.ok(assets.some((a) => a.name === "latest.json.sig"));
  assert.match(run(assets, attest(assets)).out, /ok {4}latest\.json: signature good/);

  const unsigned = assets.filter((a) => a.name !== "latest.json.sig");
  const without = run(unsigned, attest(unsigned), ["--publish"]);
  assert.equal(without.code, 1, without.out);
  assert.match(without.out, /FAIL {2}missing: latest\.json\.sig/);
  assert.doesNotMatch(without.calls, /release edit/);

  const wrong = run(assets, attest(assets), ["--publish"], signature("another release"));
  assert.equal(wrong.code, 1, wrong.out);
  assert.match(wrong.out, /FAIL {2}latest\.json\.sig does not check out/);
  assert.doesNotMatch(wrong.calls, /release edit/);
});

test("no attestation that verifies is a failure, not a pass", () => {
  const r = run(complete(), null);
  assert.equal(r.code, 1);
  assert.match(r.out, /FAIL {2}no build attestation/);
});

test("a check alone publishes nothing, and a pre-release is never right", () => {
  const assets = complete();
  const only = run(assets, attest(assets));
  assert.equal(only.code, 0, only.out);
  assert.match(only.out, /is a draft: nobody else sees it yet/);
  assert.doesNotMatch(only.calls, /release edit/);
  const pre = run(assets, attest(assets), ["--publish"], undefined, { isPrerelease: true, isDraft: false });
  assert.equal(pre.code, 1, pre.out);
  assert.doesNotMatch(pre.calls, /release edit/);
});

test("the release is a draft until fast-release.sh has checked it", () => {
  const read = (p) => fs.readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
  const publish = read(".github/workflows/publish.yml");
  assert.match(publish, /draft: \$\{\{ steps\.latest\.outputs\.draft \}\}\n\s+prerelease: false/);
  assert.match(publish, /FULL_RELEASE: \$\{\{ github\.event\.inputs\.draft == 'false' \}\}/);
  assert.match(read(".github/workflows/release-tag.yml"), /-f draft="\$DRAFT"/);
  const fast = read("scripts/release/fast-release.sh");
  assert.ok(fast.indexOf("-f draft=true") > 0);
  assert.ok(fast.indexOf('verify-release.sh "v$V" --publish') > fast.indexOf('gh run watch "$PUB" --exit-status'));
  for (const f of [publish, read(".github/workflows/release-tag.yml"), fast]) assert.doesNotMatch(f, /inputs\.prerelease|-f prerelease/);
});
