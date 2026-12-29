// scripts/release/mirror-sourceforge.sh with a fake `gh` and a folder in place of SourceForge.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import nodeTest from "node:test";

const has = (tool) => spawnSync(tool, ["--version"]).status === 0;
const ready = process.platform !== "win32" && ["rsync", "jq", "sha256sum"].every(has);
const test = (name, fn) => nodeTest(name, { skip: ready ? false : "needs bash, rsync, jq and sha256sum" }, fn);

const script = path.join(import.meta.dirname, "mirror-sourceforge.sh");
const FAKE_GH = `#!/usr/bin/env bash
case "$1 $2" in
  "release view") cat "$FAKE_STATE/release.json" ;;
  "release download")
    echo "$5" >> "$FAKE_STATE/downloads.log"
    while [ $# -gt 0 ]; do case "$1" in --pattern) name="$2" ;; --dir) dir="$2" ;; esac; shift; done
    cp "$FAKE_STATE/assets/$name" "$dir/$name" ;;
  *) echo "fake gh: unexpected $*" >&2; exit 1 ;;
esac
`;

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const key = publicKey.export({ type: "spki", format: "der" }).subarray(12).toString("base64");

/** A release 9.9.9 and an empty mirror; `spoil` may change the release before the script runs. */
function setUp(t, { release = {}, version = "9.9.9", spoil = () => {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mirror-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = (...p) => path.join(dir, ...p);
  for (const d of ["assets", "bin"]) fs.mkdirSync(at(d));
  const manifest = JSON.stringify({ version });
  const files = {
    "PS5Upload-9.9.9-linux-x64.zip": "the app",
    LICENSE: "licence",
    "latest.json": manifest,
    "latest.json.sig": sign(null, Buffer.from(manifest), privateKey).toString("base64"),
  };
  spoil(files);
  const assets = Object.entries(files).map(([name, body]) => {
    fs.writeFileSync(at("assets", name), body);
    return { name, digest: `sha256:${createHash("sha256").update(body).digest("hex")}` };
  });
  fs.writeFileSync(at("release.json"), JSON.stringify({ isDraft: false, isPrerelease: false, assets, ...release }));
  fs.writeFileSync(at("keys.rs"), `const PUBLIC_KEYS: &[&str] = &["${key}"];`);
  fs.writeFileSync(at("bin", "gh"), FAKE_GH, { mode: 0o755 });
  const run = (...args) => {
    const r = spawnSync("bash", [script, "v9.9.9", "--to", at("mirror"), ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${at("bin")}${path.delimiter}${process.env.PATH}`,
        FAKE_STATE: dir,
        UPDATE_KEYS_SOURCE: at("keys.rs"),
        PS5UPLOAD_MIRROR_CACHE: at("cache"),
      },
    });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  // Not there before the first upload.
  const mirror = () =>
    fs.existsSync(at("mirror")) ? fs.readdirSync(at("mirror"), { recursive: true }).map(String).sort() : [];
  return { at, run, mirror, files };
}

const ALL = ["9.9.9", "9.9.9/LICENSE", "9.9.9/PS5Upload-9.9.9-linux-x64.zip", "latest.json", "latest.json.sig"];

test("puts every file on the mirror, the manifest beside the versions, and keeps older ones", (t) => {
  const { at, run, mirror, files } = setUp(t);
  fs.mkdirSync(at("mirror", "9.9.8"), { recursive: true });
  fs.writeFileSync(at("mirror", "9.9.8", "old.zip"), "old");
  fs.writeFileSync(at("mirror", "latest.json"), '{"version":"9.9.8"}');
  const r = run();
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(mirror(), ["9.9.8", "9.9.8/old.zip", ...ALL]);
  assert.equal(fs.readFileSync(at("mirror", "latest.json"), "utf8"), files["latest.json"]);
  assert.ok(!fs.existsSync(at("cache", "v9.9.9")), "nothing left on this computer");
  // Again: nothing to do, and no harm.
  assert.equal(run().code, 0);
});

test("a dry run does everything but the upload", (t) => {
  const { run, mirror, at } = setUp(t);
  const r = run("--dry-run");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /not sent[^]*9\.9\.9\/LICENSE[^]*latest\.json\.sig\n +latest\.json\n$/);
  assert.deepEqual(mirror(), []);
  // The files it fetched are used by the real run.
  fs.writeFileSync(at("downloads.log"), "");
  assert.equal(run().code, 0);
  assert.equal(fs.readFileSync(at("downloads.log"), "utf8"), "");
});

test("a draft, a release not promoted yet and an unknown one are not mirrored", (t) => {
  for (const [release, why] of [
    [{ isDraft: true }, /is a draft/],
    [{ isPrerelease: true }, /not promoted yet/],
  ]) {
    const { run, mirror } = setUp(t, { release });
    const r = run();
    assert.equal(r.code, 1);
    assert.match(r.out, why);
    assert.deepEqual(mirror(), []);
  }
});

test("a file that is not GitHub's stops it before anything is sent", (t) => {
  const { at, run, mirror } = setUp(t);
  fs.writeFileSync(at("assets", "LICENSE"), "something else");
  const r = run();
  assert.equal(r.code, 1);
  assert.match(r.out, /LICENSE does not have GitHub's SHA-256/);
  assert.deepEqual(mirror(), []);
});

test("without a good signature, or with another version's manifest, it is refused", (t) => {
  for (const [options, why] of [
    [{ spoil: (f) => delete f["latest.json.sig"] }, /no signed latest\.json/],
    [{ spoil: (f) => (f["latest.json"] += " ") }, /not signed by a key the app has/],
    [{ version: "9.9.8" }, /not of 9\.9\.9/],
  ]) {
    const { run, mirror } = setUp(t, options);
    const r = run();
    assert.equal(r.code, 1);
    assert.match(r.out, why);
    assert.deepEqual(mirror(), []);
  }
});

test("the mirror never goes back to an older version", (t) => {
  const { at, run, mirror } = setUp(t);
  fs.mkdirSync(at("mirror"));
  fs.writeFileSync(at("mirror", "latest.json"), '{"version":"9.10.0"}');
  const r = run();
  assert.equal(r.code, 1);
  assert.match(r.out, /has 9\.10\.0, newer than 9\.9\.9/);
  assert.deepEqual(mirror(), ["latest.json"]);
});
