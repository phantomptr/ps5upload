// The website's own links: every href and src in the pages (and in every translation, which
// carries its own copies of the links) names a file the site has, and every #anchor names an id
// on the page it points at. A renamed section or a moved file otherwise breaks quietly.
//
// Pages checked: the home page, the Share page and the FAQ page (made here, in memory, the way
// scripts/site-faq.mjs makes it on a deploy). Files a deploy writes are taken as there.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { renderFaq } from "./site-faq.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const site = path.join(root, "site");
const read = (...p) => readFileSync(path.join(root, ...p), "utf8");

/** Written by .github/workflows/pages.yml on each deploy, not committed. */
const DEPLOYED = new Set(["faq/index.html", "altstore.json"]);

const faq = (() => {
  const { toc, body } = renderFaq(read("FAQ.md"));
  return read("scripts", "site-faq.html")
    .replace("<!--FAQ:TOC-->", () => toc)
    .replace("<!--FAQ:BODY-->", () => body);
})();
const pages = {
  "index.html": read("site", "index.html"),
  "share/index.html": read("site", "share", "index.html"),
  "faq/index.html": faq,
};
const ids = Object.fromEntries(
  Object.entries(pages).map(([p, html]) => [p, new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]))]),
);

/** The problems with the links in `html`, a page (or a piece of one) served at `at`. */
function broken(html, at) {
  const out = [];
  for (const m of html.matchAll(/\s(?:href|src|srcset|poster)="([^"]+)"/g)) {
    const link = m[1].split(" ")[0];
    // Another site, or another app (mailto:, feather://…): not this site's to keep.
    if (/^[a-z][a-z0-9+.-]*:/i.test(link)) continue;
    if (link.startsWith("/")) {
      // The site also answers at phantomptr.github.io/ps5upload/, where "/" is another site.
      out.push(`${link}: starts at the server's root`);
      continue;
    }
    const [file, hash] = link.split("#");
    let target = path.posix.normalize(path.posix.join(path.posix.dirname(at), file.split("?")[0] || path.posix.basename(at)));
    if (target.startsWith("..")) {
      out.push(`${link}: leaves the site`);
      continue;
    }
    const onDisk = path.join(site, target);
    if (file.endsWith("/") || target === "." || (existsSync(onDisk) && statSync(onDisk).isDirectory())) {
      // GitHub Pages redirects "rooms" to "rooms/", dropping nothing, but a relative link from
      // the page then means something else: name folders with their slash.
      if (file && !file.endsWith("/") && target !== ".") out.push(`${link}: a folder without its "/"`);
      target = path.posix.join(target === "." ? "" : target, "index.html");
    }
    if (!(target in pages) && !DEPLOYED.has(target) && !existsSync(path.join(site, target))) {
      out.push(`${link}: no ${target} in site/`);
      continue;
    }
    if (hash && ids[target] && !ids[target].has(decodeURIComponent(hash))) out.push(`${link}: no id="${hash}" in ${target}`);
  }
  return out;
}

for (const [at, html] of Object.entries(pages)) {
  test(`${at}: every link and anchor leads somewhere`, () => {
    assert.deepEqual(broken(html, at), []);
  });
}

test("every translation's links lead somewhere", () => {
  const shell = read("scripts", "site-faq.html");
  const faqKeys = new Set([...shell.matchAll(/data-i18n="([^"]+)"/g)].map((m) => m[1]));
  const homeKeys = new Set([...pages["index.html"].matchAll(/data-i18n="([^"]+)"/g)].map((m) => m[1]));
  const problems = [];
  for (const f of readdirSync(path.join(site, "i18n")).filter((n) => n.endsWith(".json"))) {
    for (const [key, text] of Object.entries(JSON.parse(read("site", "i18n", f)))) {
      // A string is put into each page that uses its key, and its links are read from there.
      const where = [homeKeys.has(key) && "index.html", faqKeys.has(key) && "faq/index.html"].filter(Boolean);
      for (const at of where) for (const p of broken(` ${text}`, at)) problems.push(`${f} ${key} (on ${at}): ${p}`);
    }
  }
  assert.deepEqual(problems, []);
});

test("the checker itself notices a broken link, a broken anchor and a rooted path", () => {
  assert.deepEqual(broken(' <a href="#download">', "index.html"), []);
  assert.equal(broken(' <a href="#no-such-section">', "index.html").length, 1);
  assert.equal(broken(' <a href="faq/#no-such-question">', "index.html").length, 1);
  assert.equal(broken(' <img src="assets/missing.png">', "index.html").length, 1);
  assert.equal(broken(' <a href="/rooms/">', "index.html").length, 1);
  assert.equal(broken(' <a href="rooms">', "index.html").length, 1);
  assert.deepEqual(broken(' <a href="../#download">', "faq/index.html"), []);
  assert.equal(broken(' <a href="faq/">', "faq/index.html").length, 1);
});
