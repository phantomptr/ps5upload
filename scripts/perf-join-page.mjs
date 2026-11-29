#!/usr/bin/env node
// How fast the Play Together guest page (/join, client/vite.join.config.ts) opens on a slow phone:
// headless Chromium (client/node_modules, Playwright) with the CPU slowed 4x and a slow mobile
// network (Chrome DevTools Protocol), the page served gzipped the way the engine serves it
// (engine web_pages.rs), its language files beside it (/join/lang/<code>.json) when there are any.
// A fresh browser context (no cache) per run.
//
//   node scripts/perf-join-page.mjs [--page <join_page.html>] [--lang-dir <dir>] [--runs 5]
//        [--langs en,de,ja] [--net slow4g|400k|none] [--cpu 4] [--json]
//
// Defaults: the engine's committed page and its lang folder, 5 runs, en and de, slow4g, CPU 4x.
// Prints the median, min and max of: the page's bytes on the wire, DOMContentLoaded, first paint
// with content (FCP), and the first render (the page's root gets its first child).
import { createRequire } from "node:module";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";

const repo = path.resolve(import.meta.dirname, "..");
const require = createRequire(path.join(repo, "client", "package.json"));
const { chromium, devices } = require("@playwright/test");

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const pageFile = path.resolve(opt("page", path.join(repo, "engine/crates/ps5upload-engine/src/join_page.html")));
const langDir = path.resolve(opt("lang-dir", path.join(path.dirname(pageFile), "join_lang")));
const runs = Number(opt("runs", "5"));
const langs = opt("langs", "en,de").split(",");
const cpu = Number(opt("cpu", "4"));
// Throughput in bytes/s. slow4g: the "Slow 4G" Lighthouse uses for mobile (150 ms RTT, 1.6 Mbps
// down, 750 kbps up); 400k: a weak signal (150 ms, 400 kbps down, 400 kbps up).
const NETS = {
  slow4g: { latency: 150, downloadThroughput: (1.6 * 1024 * 1024) / 8, uploadThroughput: (750 * 1024) / 8 },
  "400k": { latency: 150, downloadThroughput: (400 * 1024) / 8, uploadThroughput: (400 * 1024) / 8 },
  none: null,
};
const netName = opt("net", "slow4g");
const net = NETS[netName];
if (net === undefined) throw new Error(`--net: one of ${Object.keys(NETS).join(", ")}`);

const html = fs.readFileSync(pageFile);
const gz = new Map();
const gzipped = (key, body) => {
  if (!gz.has(key)) gz.set(key, zlib.gzipSync(body));
  return gz.get(key);
};
const server = http.createServer((req, res) => {
  const p = new URL(req.url, "http://x").pathname;
  let body = null;
  let type = "text/html; charset=utf-8";
  if (p === "/join") body = html;
  const m = p.match(/^\/join\/lang\/([\w-]+)\.json$/);
  if (m && fs.existsSync(path.join(langDir, `${m[1]}.json`))) {
    body = fs.readFileSync(path.join(langDir, `${m[1]}.json`));
    type = "application/json";
  }
  if (!body) {
    res.writeHead(404).end();
    return;
  }
  const z = /gzip/.test(req.headers["accept-encoding"] ?? "");
  res.writeHead(200, { "content-type": type, ...(z ? { "content-encoding": "gzip" } : {}), "cache-control": "no-cache" });
  res.end(z ? gzipped(p, body) : body);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

const browser = await chromium.launch({ args: ["--mute-audio"] });
const phone = devices["Pixel 7"];
const results = [];
try {
  for (const lang of langs) {
    for (let i = 0; i < runs; i++) {
      const ctx = await browser.newContext({ ...phone, locale: lang });
      await ctx.addInitScript(() => {
        new MutationObserver((_, obs) => {
          const root = document.getElementById("root");
          if (root && root.firstChild) {
            window.__firstRender = performance.now();
            window.__firstText = root.innerText.slice(0, 80);
            obs.disconnect();
          }
        }).observe(document, { childList: true, subtree: true });
      });
      const page = await ctx.newPage();
      const cdp = await ctx.newCDPSession(page);
      await cdp.send("Network.enable");
      await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
      if (net) await cdp.send("Network.emulateNetworkConditions", { offline: false, ...net });
      if (cpu > 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });
      let wire = 0;
      cdp.on("Network.loadingFinished", (e) => (wire += e.encodedDataLength));
      await page.goto(`http://127.0.0.1:${port}/join#i=00112233445566778899aabbccddeeff&n=Ann`, { waitUntil: "domcontentloaded", timeout: 120_000 });
      await page.waitForFunction(() => window.__firstRender !== undefined, null, { timeout: 120_000 });
      const m = await page.evaluate(() => {
        const nav = performance.getEntriesByType("navigation")[0];
        const fcp = performance.getEntriesByName("first-contentful-paint")[0];
        return {
          responseEnd: nav.responseEnd,
          dcl: nav.domContentLoadedEventEnd,
          fcp: fcp ? fcp.startTime : null,
          firstRender: window.__firstRender,
          text: window.__firstText,
          pageLang: document.documentElement.lang,
        };
      });
      // FCP lands a frame after the render: give it a moment.
      if (m.fcp === null) {
        await page.waitForTimeout(500);
        m.fcp = await page.evaluate(() => performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? null);
      }
      results.push({ lang, run: i, wire, ...m });
      await ctx.close();
    }
  }
} finally {
  await browser.close();
  server.close();
}

const stat = (xs) => {
  const s = xs.filter((x) => typeof x === "number").sort((a, b) => a - b);
  if (!s.length) return "n/a";
  const med = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  return `${med.toFixed(0)} (${s[0].toFixed(0)}-${s[s.length - 1].toFixed(0)})`;
};
if (args.includes("--json")) console.log(JSON.stringify(results));
console.log(`page ${path.relative(repo, pageFile)} ${(html.length / 1024).toFixed(1)} KiB raw, ${(zlib.gzipSync(html).length / 1024).toFixed(1)} KiB gzip; net ${netName}${net ? ` (${net.latency} ms, ${((net.downloadThroughput * 8) / 1024).toFixed(0)} kbps down)` : ""}, CPU ${cpu}x, ${runs} runs`);
for (const lang of langs) {
  const r = results.filter((x) => x.lang === lang);
  console.log(
    `  ${lang.padEnd(5)} page lang=${r[0]?.pageLang} wire KiB ${stat(r.map((x) => x.wire / 1024))} | DCL ms ${stat(r.map((x) => x.dcl))} | FCP ms ${stat(r.map((x) => x.fcp))} | first render ms ${stat(r.map((x) => x.firstRender))}  "${(r[0]?.text ?? "").replace(/\s+/g, " ").slice(0, 40)}"`,
  );
}
