#!/usr/bin/env node
// The signature of latest.json (Ed25519 over its exact bytes, as base64 in latest.json.sig).
//
//   sign-manifest.mjs sign <latest.json> <latest.json.sig>     the key comes from UPDATE_SIGNING_KEY
//   sign-manifest.mjs verify <latest.json> <latest.json.sig>   against the keys in the app
//   sign-manifest.mjs public-key <key.pem>                     the line for PUBLIC_KEYS in the app
//
// The app believes a latest.json from a mirror only with this signature
// (client/src-tauri/src/commands/update_sources.rs). GitHub's own needs none, so without the key
// `sign` warns, writes nothing and succeeds: the release still comes out.
//
// The private key (PKCS#8 PEM, `openssl genpkey -algorithm ed25519`) is only ever read. Nothing
// here prints it, or an error text that could quote it.
//
// Exit codes: 0 done, 1 not verified, 2 usage or a file that can't be read.
import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const APP = path.join(import.meta.dirname, "../../client/src-tauri/src/commands/update_sources.rs");
/** What comes before the 32 bytes of the key in an Ed25519 public key's DER form. */
const DER_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** The public keys the app trusts: the base64 strings in its PUBLIC_KEYS list. */
function appKeys() {
  const source = fs.readFileSync(process.env.UPDATE_KEYS_SOURCE || APP, "utf8");
  const list = /const PUBLIC_KEYS: &\[&str\] = &\[([^\]]*)\]/.exec(source);
  if (!list) throw new Error("no PUBLIC_KEYS list in the app's update_sources.rs");
  // Strings before comments: a key (base64) can have // in it.
  return [...list[1].matchAll(/"([^"]+)"|\/\/.*/g)].flatMap((m) => m[1] ?? []);
}

const publicOf = (key) => createPublicKey(key).export({ type: "spki", format: "der" }).subarray(DER_PREFIX.length).toString("base64");

function privateKey(pem) {
  let key;
  try {
    key = createPrivateKey(pem);
  } catch {
    return null;
  }
  return key.asymmetricKeyType === "ed25519" ? key : null;
}

function signs(publicKey, data, signature) {
  const der = Buffer.concat([DER_PREFIX, Buffer.from(publicKey, "base64")]);
  return verify(null, data, createPublicKey({ key: der, format: "der", type: "spki" }), signature);
}

const [mode, a, b] = process.argv.slice(2);
if (mode === "sign" && a && b) {
  const pem = process.env.UPDATE_SIGNING_KEY?.trim();
  const key = pem ? privateKey(pem) : null;
  if (!key) {
    console.log(
      pem
        ? "::error::UPDATE_SIGNING_KEY is not an Ed25519 private key (PEM): latest.json is not signed, and the app takes no unsigned update"
        : "::error::no UPDATE_SIGNING_KEY: latest.json is not signed, and the app takes no unsigned update",
    );
    process.exit(1);
  }
  const data = fs.readFileSync(a);
  fs.writeFileSync(b, `${sign(null, data, key).toString("base64")}\n`);
  if (!appKeys().includes(publicOf(key))) {
    console.log("::warning::latest.json is signed with a key this version of the app doesn't have in PUBLIC_KEYS");
  }
  console.log(`signed ${path.basename(a)}`);
} else if (mode === "verify" && a && b) {
  const keys = appKeys();
  if (!keys.length) {
    console.log("the app has no public key yet: signature not checked");
    process.exit(process.env.REQUIRE_KEY ? 1 : 0);
  }
  const signature = Buffer.from(fs.readFileSync(b, "utf8").trim(), "base64");
  const data = fs.readFileSync(a);
  if (signature.length !== 64 || !keys.some((k) => signs(k, data, signature))) {
    console.error(`${path.basename(b)} is not a signature of ${path.basename(a)} by a key the app has`);
    process.exit(1);
  }
  console.log(`${path.basename(a)}: signature good`);
} else if (mode === "public-key" && a) {
  const key = privateKey(fs.readFileSync(a));
  if (!key) {
    console.error("not an Ed25519 private key (PEM)");
    process.exit(2);
  }
  console.log(publicOf(key));
} else {
  console.error("usage: sign-manifest.mjs sign|verify <latest.json> <latest.json.sig> | public-key <key.pem>");
  process.exit(2);
}
