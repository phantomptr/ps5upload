#!/usr/bin/env node
// The engine embeds two built pages, committed as files: join_page.html (Play Together guests,
// with its other languages in join_lang/)
// and pad_page.html (the phone controller). The website carries a copy of each too,
// site/join/index.html and site/pad/index.html, where internet links open. A source or translation edit without a
// rebuild passes every other check and never reaches a phone, so this rebuilds them and fails if a
// file changed (or the site's copy is not the engine's page byte for byte).
// The rebuilt files stay in the tree: after a failure, commit them.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");
const pages = [
  // The guest page, and its other languages a small file each beside it (13.0.8): the engine's
  // folder and the website's, the same files.
  ["build:join", ["engine/crates/ps5upload-engine/src/join_page.html", "site/join/index.html"], ["engine/crates/ps5upload-engine/src/join_lang", "site/join/lang"]],
  ["build:pad", ["engine/crates/ps5upload-engine/src/pad_page.html", "site/pad/index.html"]],
  // The website's Rooms page (Play Rooms, 13.0.0): the site only, no engine copy.
  ["build:rooms", ["site/rooms/index.html"], ["site/rooms/lang"]],
  // The website's Play page (13.1.36): the built-in hub embeds the same files.
  ["build:play", ["site/play/index.html"], ["site/play/lang"]],
];

const stale = [];
for (const [script, files, dirs = []] of pages) {
  const before = files.map((f) => {
    const abs = path.join(repoRoot, f);
    return [f, abs, fs.existsSync(abs) ? fs.statSync(abs) : null];
  });
  const build = spawnSync("npm", ["run", script], {
    cwd: path.join(repoRoot, "client"),
    stdio: "inherit",
    shell: os.platform() === "win32",
  });
  if (build.status !== 0) {
    process.stderr.write(`embedded pages: npm run ${script} failed with exit ${build.status}\n`);
    process.exit(build.status || 1);
  }
  for (const [file, abs, stat] of before) {
    // Untracked (never committed) counts as stale too.
    const tracked = spawnSync("git", ["ls-files", "--error-unmatch", "--", file], { cwd: repoRoot }).status === 0;
    const diff = spawnSync("git", ["diff", "--quiet", "--", file], { cwd: repoRoot });
    if (!tracked || diff.status !== 0) stale.push([script, file]);
    // Same bytes: keep the old time, or cargo recompiles the engine crate after every check.
    else if (stat) fs.utimesSync(abs, stat.atime, stat.mtime);
  }
  // A folder of outputs: anything changed, added or gone in it.
  for (const dir of dirs) {
    const st = spawnSync("git", ["status", "--porcelain", "--", dir], { cwd: repoRoot, encoding: "utf8" });
    if (st.status !== 0 || st.stdout.trim()) stale.push([script, dir]);
  }
  if (dirs.length > 1) {
    const list = (d) => fs.readdirSync(path.join(repoRoot, d)).sort();
    const [first, ...rest] = dirs;
    for (const d of rest) {
      const same = list(d).join() === list(first).join() && list(first).every((f) => fs.readFileSync(path.join(repoRoot, first, f)).equals(fs.readFileSync(path.join(repoRoot, d, f))));
      if (!same) {
        process.stderr.write(`embedded pages: ${d} differs from ${first}\n`);
        process.exit(1);
      }
    }
  }
  // Every output of one build is the same page.
  const [first, ...rest] = files.map((f) => fs.readFileSync(path.join(repoRoot, f)));
  for (const [i, b] of rest.entries()) {
    if (!b.equals(first)) {
      process.stderr.write(`embedded pages: ${files[i + 1]} differs from ${files[0]}\n`);
      process.exit(1);
    }
  }
}

if (stale.length) {
  for (const [script, file] of stale) {
    process.stderr.write(`embedded pages: ${file} is stale. Run npm run ${script} in client/ and commit it.\n`);
  }
  process.exit(1);
}
process.stdout.write("embedded pages: all match their sources\n");
