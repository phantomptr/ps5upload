// scripts/release/sign-manifest.mjs: the signature the app checks before it believes a mirror.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const script = path.join(import.meta.dirname, "sign-manifest.mjs");
const app = path.join(import.meta.dirname, "../../client/src-tauri/src/commands/update_sources.rs");

/** A key for tests only: 32 times the byte 7, as in the app's own test of this signature. */
const pem = createPrivateKey({
  key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, 7)]),
  format: "der",
  type: "pkcs8",
}).export({ type: "pkcs8", format: "pem" });

function run(args, env = {}, keys = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sign-manifest-"));
  try {
    const at = (name) => path.join(dir, name);
    fs.writeFileSync(at("latest.json"), '{"version":"9.9.9"}');
    fs.writeFileSync(at("other.json"), '{"version":"9.9.8"}');
    fs.writeFileSync(at("key.pem"), pem);
    fs.writeFileSync(at("keys.rs"), `const PUBLIC_KEYS: &[&str] = &[\n  // "a comment"\n${keys.map((k) => `  "${k}",\n`).join("")}];`);
    const sig = [];
    const said = args.map((one) => {
      const r = spawnSync(process.execPath, [script, ...one.map((a) => (a.includes(".") ? at(a) : a))], {
        encoding: "utf8",
        env: { ...process.env, UPDATE_SIGNING_KEY: "", UPDATE_KEYS_SOURCE: at("keys.rs"), ...env },
      });
      sig.push(fs.existsSync(at("s.sig")) ? fs.readFileSync(at("s.sig"), "utf8") : null);
      return { code: r.status, out: r.stdout + r.stderr };
    });
    return { said, sig: sig.at(-1) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const SIGN = ["sign", "latest.json", "s.sig"];
const VERIFY = ["verify", "latest.json", "s.sig"];
const publicKey = run([["public-key", "key.pem"]]).said[0].out.trim();

test("signs what the app's own test expects", () => {
  const { said, sig } = run([SIGN], { UPDATE_SIGNING_KEY: pem }, [publicKey]);
  assert.equal(said[0].code, 0, said[0].out);
  assert.doesNotMatch(said[0].out, /warning/);
  const rust = fs.readFileSync(app, "utf8");
  assert.ok(rust.includes(`"${publicKey}"`), publicKey);
  assert.ok(rust.includes(sig.trim()), sig);
});

test("a key with // in it is read whole, and a comment is no key", () => {
  // About one key in 80 has it; cut off there, the app seemed to have no key at all.
  let keys;
  let key;
  do {
    keys = generateKeyPairSync("ed25519");
    key = keys.publicKey.export({ type: "spki", format: "der" }).subarray(12).toString("base64");
  } while (!key.includes("//"));
  const env = { UPDATE_SIGNING_KEY: keys.privateKey.export({ type: "pkcs8", format: "pem" }), REQUIRE_KEY: "1" };
  const { said } = run([SIGN, VERIFY], env, [key]);
  assert.doesNotMatch(said[0].out, /warning/);
  assert.equal(said[1].code, 0, said[1].out);
  assert.match(said[1].out, /signature good/);
});

test("a signature counts for its own manifest and a key in the app only", () => {
  const env = { UPDATE_SIGNING_KEY: pem };
  assert.equal(run([SIGN, VERIFY], env, ["CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk=", publicKey]).said[1].code, 0);
  assert.equal(run([SIGN, ["verify", "other.json", "s.sig"]], env, [publicKey]).said[1].code, 1);
  const stranger = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).subarray(12);
  const r = run([SIGN, VERIFY], env, [stranger.toString("base64")]);
  assert.match(r.said[0].out, /::warning::.*doesn't have in PUBLIC_KEYS/);
  assert.equal(r.said[1].code, 1);
});

test("an app without a key checks nothing, unless one is required", () => {
  const env = { UPDATE_SIGNING_KEY: pem };
  assert.equal(run([SIGN, VERIFY], env).said[1].code, 0);
  assert.equal(run([SIGN, VERIFY], { ...env, REQUIRE_KEY: "1" }).said[1].code, 1);
});

test("without a usable key signing fails, with a reason that quotes nothing", () => {
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
  for (const key of ["", "  ", "sEcReT", rsa]) {
    const { said, sig } = run([SIGN], { UPDATE_SIGNING_KEY: key });
    assert.equal(said[0].code, 1);
    assert.equal(sig, null);
    assert.match(said[0].out, /^::error::[^\n]*\n$/);
    assert.doesNotMatch(said[0].out, /sEcReT|BEGIN/);
  }
});
