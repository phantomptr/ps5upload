// The stored Gradle checksums go into the generated Android project only when they were made for
// the versions being built; an update of Tauri builds without them, with a warning.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { apply, changes, madeFor } from "./android-gradle-checksums.mjs";

const HASH = "ab".repeat(32);
const lock = (tauri) =>
  ["serde 1.0.0", `tauri ${tauri}`, "tauri-build 9.9.9", "tauri-plugin-fs 2.8.0"]
    .map((p) => p.split(" "))
    .map(([n, v]) => `[[package]]\nname = "${n}"\nversion = "${v}"\n`)
    .join("\n");

/** Runs `fn` on a throwaway repository with a generated project and checksums made for it. */
function withProject(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gradle-checksums-"));
  const put = (p, text) => {
    fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    fs.writeFileSync(path.join(root, p), text);
  };
  const gen = "client/src-tauri/gen/android";
  try {
    put("client/package-lock.json", JSON.stringify({ packages: { "node_modules/@tauri-apps/cli": { version: "2.1.0" } } }));
    put("client/src-tauri/Cargo.lock", lock("2.13.1"));
    for (const f of ["build.gradle.kts", "buildSrc/build.gradle.kts", "app/build.gradle.kts"]) put(`${gen}/${f}`, `// ${f}\n`);
    put(`${gen}/gradle/wrapper/gradle-wrapper.properties`, "distributionUrl=https\\://example.invalid/gradle-9.zip\nzipStorePath=x\n");
    put("client/src-tauri/android-gradle/verification-metadata.xml", "<verification-metadata/>");
    put("client/src-tauri/android-gradle/made-for.json", JSON.stringify({ for: madeFor(root), gradleSha256: HASH }));
    fn({
      root,
      put,
      gen,
      applied: () => fs.existsSync(path.join(root, gen, "gradle/verification-metadata.xml")),
      wrapper: () => fs.readFileSync(path.join(root, gen, "gradle/wrapper/gradle-wrapper.properties"), "utf8"),
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("the checksums go in, once, when they are for these versions", () => {
  withProject(({ root, applied, wrapper }) => {
    assert.deepEqual(madeFor(root).gradle, "https://example.invalid/gradle-9.zip");
    assert.equal(madeFor(root)["tauri-build"], undefined);
    apply(root, "linux-x64");
    assert.match(apply(root, "linux-x64"), /are checked by SHA-256/);
    assert.ok(applied());
    assert.equal(wrapper().match(/distributionSha256Sum=/g).length, 1);
    assert.ok(wrapper().includes(`\ndistributionSha256Sum=${HASH}\n`));
  });
});

test("another Tauri or another package list: no checks, a warning that names it, and the build goes on", () => {
  withProject(({ root, put, gen, applied, wrapper }) => {
    apply(root, "linux-x64");
    put("client/src-tauri/Cargo.lock", lock("2.14.0"));
    assert.match(apply(root, "linux-x64"), /^::warning::.*tauri \(2\.13\.1, now 2\.14\.0\)/);
    assert.equal(applied(), false);
    assert.doesNotMatch(wrapper(), /distributionSha256Sum/);
    put("client/src-tauri/Cargo.lock", lock("2.13.1"));
    put(`${gen}/app/build.gradle.kts`, "// a new dependency\n");
    assert.match(apply(root, "linux-x64"), /^::warning::.*app\/build\.gradle\.kts/);
  });
});

test("a Mac builds without them", () => {
  withProject(({ root, applied }) => {
    apply(root, "linux-x64");
    assert.match(apply(root, "darwin-arm64"), /not checked/);
    assert.equal(applied(), false);
  });
});

test("changes names what was added, removed and changed", () => {
  assert.deepEqual(changes({ a: "1", b: "2", c: "3" }, { a: "1", b: "5", d: "4" }), [
    "b (2, now 5)",
    "c (3, now none)",
    "d (none, now 4)",
  ]);
});
