#!/usr/bin/env node
// SHA-256 checks of everything Gradle downloads for the Android build: Gradle itself and every
// package and plugin (Gradle's "dependency verification"). A file that changed under the same
// version stops the build.
//
//   node scripts/release/android-gradle-checksums.mjs apply
//       Puts the stored checksums into the generated project. android-postinit-patch.sh runs it.
//   node scripts/release/android-gradle-checksums.mjs relax
//       publish.yml, after a failed build: a file that has no stored checksum is let through from
//       now on, one whose checksum is wrong still stops the build.
//   node scripts/release/android-gradle-checksums.mjs write
//       Makes them again, on Linux x64, after `make android-init` and one `make android-build`
//       (JAVA_HOME, ANDROID_HOME and NDK_HOME set). Look at the change, then commit it.
//
// The packages follow the versions of Tauri and its plugins, which bring their own Gradle files.
// So the checksums are stored with the versions they were made for (made-for.json), and are used
// only when those are the ones being built. After an update of Tauri the build goes on without
// the checks and says so (a warning in CI) until `write` was run: an update never costs a release its
// Android app.
//
// Linux x64 only, where CI and the releases build: some of Android's tools are other files on a Mac.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** What android-postinit-patch.sh (step 21) adds to app/build.gradle.kts. It asks for no package, so
 *  the file is compared without it; anything else added there still counts as another file. */
export const NATIVE_COMPRESSED = `
// ps5upload: the native code compressed in the APK (android-postinit-patch.sh)
android { packaging { jniLibs { useLegacyPackaging = true } } }
`;

/** What decides which packages Gradle asks for: {name: version or SHA-256}. */
export function madeFor(root) {
  const read = (p) => fs.readFileSync(path.join(root, p), "utf8").replace(/\r\n/g, "\n");
  const out = {
    "@tauri-apps/cli": JSON.parse(read("client/package-lock.json")).packages["node_modules/@tauri-apps/cli"].version,
  };
  for (const [, name, version] of read("client/src-tauri/Cargo.lock").matchAll(
    /^\[\[package\]\]\nname = "(tauri|tauri-plugin-[^"]+)"\nversion = "([^"]+)"/gm,
  )) {
    out[name] = version;
  }
  // The project's own list of packages, as generated and patched.
  for (const f of ["build.gradle.kts", "buildSrc/build.gradle.kts", "app/build.gradle.kts"]) {
    const text = read(`client/src-tauri/gen/android/${f}`).replace(NATIVE_COMPRESSED, "");
    out[f] = createHash("sha256").update(text).digest("hex");
  }
  const wrapper = read("client/src-tauri/gen/android/gradle/wrapper/gradle-wrapper.properties");
  out.gradle = /^distributionUrl=(.*)$/m.exec(wrapper)[1].replaceAll("\\", "");
  return out;
}

/** The entries of two such lists that differ, as "name (was, now)". */
export function changes(was, now) {
  return [...new Set([...Object.keys(was), ...Object.keys(now)])]
    .filter((k) => was[k] !== now[k])
    .map((k) => `${k} (${was[k] ?? "none"}, now ${now[k] ?? "none"})`);
}

const places = (root) => {
  const gradle = path.join(root, "client/src-tauri/gen/android/gradle");
  const stored = path.join(root, "client/src-tauri/android-gradle");
  return {
    project: path.dirname(gradle),
    wrapper: path.join(gradle, "wrapper/gradle-wrapper.properties"),
    applied: path.join(gradle, "verification-metadata.xml"),
    metadata: path.join(stored, "verification-metadata.xml"),
    madeFor: path.join(stored, "made-for.json"),
  };
};

/** Takes the checks out of the generated project. */
function clear(p) {
  fs.rmSync(p.applied, { force: true });
  const text = fs.readFileSync(p.wrapper, "utf8");
  fs.writeFileSync(p.wrapper, text.replace(/^distributionSha256Sum=.*\n?/m, ""));
}

/** Puts the stored checksums into the generated project, or says why not. */
export function apply(root, host = `${process.platform}-${process.arch}`) {
  const p = places(root);
  clear(p);
  if (host !== "linux-x64") return `gradle: packages not checked by SHA-256 on ${host} (Linux x64 only)`;
  const stored = JSON.parse(fs.readFileSync(p.madeFor, "utf8"));
  const diff = changes(stored.for, madeFor(root));
  if (diff.length) {
    return (
      "::warning::Gradle's packages are not checked by SHA-256: the stored checksums are for other versions: " +
      `${diff.join(", ")}. Run node scripts/release/android-gradle-checksums.mjs write`
    );
  }
  fs.copyFileSync(p.metadata, p.applied);
  const text = fs.readFileSync(p.wrapper, "utf8");
  fs.writeFileSync(p.wrapper, `${text.trimEnd()}\ndistributionSha256Sum=${stored.gradleSha256}\n`);
  return "gradle: Gradle and its packages are checked by SHA-256";
}

const xmlText = (s) =>
  s.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&");
const xmlAttr = (s) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const literal = (s) => s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
const only = (s) => `^${literal(s)}$`;
const noneOf = (names) => `^(?!(?:${[...names].map(literal).join("|")})$).*$`;

/**
 * Trust rules for every file that `metadata` has no checksum for, and for none that it has one for:
 * a group it doesn't list, a package it doesn't list in a group it does, and so on down to the file.
 * [{group, name?, version?, file?}], each a regular expression for the whole value.
 */
export function trustUnlisted(metadata) {
  const groups = new Map();
  const child = (map, key) => map.get(key) ?? map.set(key, new Map()).get(key);
  for (const [, group, name, version, body] of metadata.matchAll(
    /<component group="([^"]*)" name="([^"]*)" version="([^"]*)">([\s\S]*?)<\/component>/g,
  )) {
    const files = child(child(child(groups, xmlText(group)), xmlText(name)), xmlText(version));
    for (const [, file] of body.matchAll(/<artifact name="([^"]*)"/g)) files.set(xmlText(file), true);
  }
  if (groups.size === 0) throw new Error("no checksums in the verification metadata");
  const rules = [{ group: noneOf(groups.keys()) }];
  for (const [g, names] of groups) {
    const group = only(g);
    rules.push({ group, name: noneOf(names.keys()) });
    for (const [n, versions] of names) {
      const name = only(n);
      rules.push({ group, name, version: noneOf(versions.keys()) });
      for (const [v, files] of versions) rules.push({ group, name, version: only(v), file: noneOf(files.keys()) });
    }
  }
  return rules;
}

/**
 * Lets files without a stored checksum through, in the generated project only. The stored checksums
 * stay in force, so whatever made the build fail, this never lets a changed file in.
 */
export function relax(root) {
  const p = places(root);
  if (!fs.existsSync(p.applied)) return "gradle: packages were not checked by SHA-256; nothing to relax";
  const text = fs.readFileSync(p.applied, "utf8");
  if (text.includes("<trusted-artifacts>")) return "gradle: only packages with a stored SHA-256 are checked";
  const end = "</configuration>";
  if (text.split(end).length !== 2) throw new Error("no <configuration> in the verification metadata");
  const rules = trustUnlisted(text).map(
    (r) => `<trust ${Object.entries(r).map(([k, v]) => `${k}="${xmlAttr(v)}"`).join(" ")} regex="true"/>`,
  );
  fs.writeFileSync(p.applied, text.replace(end, () => `<trusted-artifacts>\n${rules.join("\n")}\n</trusted-artifacts>\n${end}`));
  return (
    "::warning::The Android build goes on without checking packages that have no stored SHA-256 (the ones that have one " +
    'are still checked). If the build before said "Dependency verification failed", run ' +
    "node scripts/release/android-gradle-checksums.mjs write"
  );
}

async function write(root) {
  if (`${process.platform}-${process.arch}` !== "linux-x64") throw new Error("run this on Linux x64, where CI builds");
  const p = places(root);
  clear(p); // Gradle adds to a file that is there
  const now = madeFor(root);
  const r = await fetch(`${now.gradle}.sha256`);
  const gradleSha256 = (await r.text()).trim();
  if (!r.ok || !/^[0-9a-f]{64}$/.test(gradleSha256)) throw new Error(`no SHA-256 at ${now.gradle}.sha256`);
  const abis = ["Universal", "Arm64", "Arm"];
  const tasks = abis.flatMap((a) => [`:app:assemble${a}Debug`, `:app:assemble${a}Release`]);
  // Our Rust library has no Gradle packages, and only `tauri android build` can start its build.
  const noRust = tasks.flatMap((t) => ["-x", t.replace(":app:assemble", ":app:rustBuild")]);
  const args = ["--no-configuration-cache", "--write-verification-metadata", "sha256", ...tasks, ...noRust];
  // With an empty Gradle folder: Gradle leaves out files it has read before and still has the
  // result of, and a build on another machine then stops at the first of them.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "gradle-home-"));
  try {
    const env = { ...process.env, GRADLE_USER_HOME: home };
    const { status } = spawnSync("./gradlew", ["--max-workers=3", ...args], { cwd: p.project, stdio: "inherit", env });
    if (status !== 0) throw new Error("Gradle failed (above)");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  fs.mkdirSync(path.dirname(p.metadata), { recursive: true });
  fs.copyFileSync(p.applied, p.metadata);
  fs.writeFileSync(p.madeFor, `${JSON.stringify({ for: now, gradleSha256 }, null, 2)}\n`);
  return apply(root);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const cmd = process.argv[2];
  if (!["apply", "relax", "write"].includes(cmd)) {
    console.error("usage: android-gradle-checksums.mjs apply | relax | write");
    process.exit(2);
  }
  console.log(cmd === "apply" ? apply(root) : cmd === "relax" ? relax(root) : await write(root));
}
