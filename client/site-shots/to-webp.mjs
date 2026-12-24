// Turn the screenshots (site-shots/out/*.png, and out/<language>/*.png) into the website's WebP
// assets (site/assets/shots/, and site/assets/shots/<language>/). Needs cwebp (brew install webp).
// Several run at once: a full set is some 1,400 pictures.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { promisify } from "node:util";

const run = promisify(execFile);

// Taken for posts and release notes; the website shows neither.
const UNUSED = /^(game|ts-found)-/;

/** Every picture under `from`, as [png, webp]. */
function pictures(from, to) {
  mkdirSync(to, { recursive: true });
  const found = [];
  for (const f of readdirSync(from).sort()) {
    if (statSync(from + f).isDirectory()) found.push(...pictures(`${from}${f}/`, `${to}${f}/`));
    else if (f.endsWith(".png") && !UNUSED.test(f)) found.push([from + f, to + f.replace(/\.png$/, ".webp")]);
  }
  return found;
}

const todo = pictures(new URL("./out/", import.meta.url).pathname, new URL("../../site/assets/shots/", import.meta.url).pathname);
const total = todo.length;
async function worker() {
  for (let next = todo.pop(); next; next = todo.pop()) {
    await run("cwebp", ["-quiet", "-q", "78", "-m", "6", next[0], "-o", next[1]]);
  }
}
await Promise.all(Array.from({ length: Math.min(8, availableParallelism()) }, worker));
console.log(`${total} pictures`);

// Where the game is in each language's Play picture (site-shots.spec.ts), in one file for site/hero.js.
const OUT = new URL("./out/", import.meta.url).pathname;
const at = {};
for (const lang of ["en", ...readdirSync(OUT).filter((f) => statSync(OUT + f).isDirectory()).sort()]) {
  const f = `${OUT}${lang === "en" ? "" : `${lang}/`}play-at.json`;
  if (existsSync(f)) at[lang] = JSON.parse(readFileSync(f, "utf8"));
}
writeFileSync(new URL("../../site/assets/shots/play-at.json", import.meta.url), `${JSON.stringify(at)}\n`);
