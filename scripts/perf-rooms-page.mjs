#!/usr/bin/env node
// How the website's Rooms page (site/rooms/index.html, client/vite.rooms.config.ts) copes with a
// long list on a slow phone: headless Chromium (client/node_modules, Playwright), CPU slowed 4x,
// a slow mobile network (Chrome DevTools Protocol) and a hub answered here after a round trip of
// its own (`--rtt`: Playwright's answers skip the browser's network throttling) with `--rooms`
// rooms whose covers come from `--games` games (blur codes, `GET /rooms/art`).
//
//   node scripts/perf-rooms-page.mjs [--rooms 120] [--games 40] [--runs 5] [--cpu 4] [--rtt 150]
//        [--refreshes 3] [--page site/rooms/index.html]
//
// Per run: when the whole list is drawn and when its covers are, then a few refreshes by hand
// (the hub answers the same rooms, a few counts changed): the main thread's script, style and
// layout time for each, and how many of the list's DOM nodes changed. Also how many cover asks
// went to the hub (one per list read at most, none on a refresh).
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

const repo = path.resolve(import.meta.dirname, "..");
const require = createRequire(path.join(repo, "client", "package.json"));
const { chromium, devices } = require("@playwright/test");

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const pageFile = path.resolve(repo, opt("page", "site/rooms/index.html"));
const ROOMS = Number(opt("rooms", "120"));
const GAMES = Number(opt("games", "40"));
const runs = Number(opt("runs", "5"));
const cpu = Number(opt("cpu", "4"));
const rtt = Number(opt("rtt", "150"));
const refreshes = Number(opt("refreshes", "3"));
const SITE = "https://ps5upload.phantomptr.com";
const HUB = "https://hub.phantomptr.com";
const slow4g = { latency: 150, downloadThroughput: (1.6 * 1024 * 1024) / 8, uploadThroughput: (750 * 1024) / 8 };

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const word = (n, seed) => Array.from({ length: n }, (_, i) => B64[(seed * 31 + i * 17 + ((seed * i) % 7)) % 64]).join("");
// A blur code: format 1, then 23 bytes (32 base64url characters in all).
const code = (g) => {
  const bytes = [1, 60 + ((g * 37) % 140), 100 + ((g * 11) % 56), 100 + ((g * 23) % 56), 0x77, ...Array.from({ length: 19 }, (_, i) => (g * 13 + i * 29) % 256)];
  let s = "";
  for (let i = 0; i < 24; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    s += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63];
  }
  return s;
};
const artId = (g) => word(10, 1000 + g);
const ART = Object.fromEntries(Array.from({ length: GAMES }, (_, g) => [artId(g), code(g)]));
const rooms = (tick) =>
  Array.from({ length: ROOMS }, (_, i) => ({
    room: word(22, i + 1),
    name: `Room ${i + 1}`,
    host: `Host ${i + 1}`,
    tag: `t${i}`,
    game: { title: `Game ${i % GAMES}`, id: null },
    art: artId(i % GAMES),
    proto: 2,
    ver: "13.0.8",
    // A refresh: a few rooms have one more player, everything else as it was.
    slots: [1 + ((i + (i % 10 === 0 ? tick : 0)) % 3), 4],
    viewers: [0, 2],
    caps: ["rooms", "knock", "viewers"],
    pw: false,
    lang: "en",
    region: "na-west",
    age_s: 60 + i,
  }));

const html = fs.readFileSync(pageFile, "utf8");
const browser = await chromium.launch({ args: ["--mute-audio"] });
const results = [];
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  for (let run = 0; run < runs; run++) {
    const ctx = await browser.newContext({ ...devices["Pixel 7"], locale: "en" });
    const asked = { list: 0, art: 0 };
    let tick = 0;
    await ctx.route(`${SITE}/**`, (route) =>
      new URL(route.request().url()).pathname === "/rooms/" ? route.fulfill({ contentType: "text/html", body: html }) : route.fulfill({ status: 404, body: "" }),
    );
    const headers = { "content-type": "application/json", "access-control-allow-origin": SITE, "cache-control": "no-store" };
    await ctx.route(`${HUB}/**`, async (route) => {
      const u = new URL(route.request().url());
      await delay(rtt);
      if (u.pathname === "/rooms/art") {
        asked.art++;
        const ids = (u.searchParams.get("i") ?? "").split(",");
        return route.fulfill({ status: 200, headers, body: JSON.stringify({ art: Object.fromEntries(ids.filter((id) => ART[id]).map((id) => [id, ART[id]])) }) });
      }
      if (u.pathname !== "/rooms") return route.fulfill({ status: 404, headers, body: "{}" });
      asked.list++;
      return route.fulfill({ status: 200, headers, body: JSON.stringify({ you: {}, proto: { min: 2, latest: 2 }, rooms: rooms(tick), next: null }) });
    });
    await ctx.addInitScript((want) => {
      window.__mut = 0;
      // How many room cards React drew again: the DevTools hook a production React still calls
      // after each commit. A component that ran (PerformedWork) whose first element is a card, in the
      // part of the tree this commit went through (as React DevTools tells).
      window.__cardRenders = 0;
      const firstHost = (f) => {
        for (let c = f.child; c; c = c.child) if (c.tag === 5) return c.stateNode;
        return null;
      };
      const walk = (f) => {
        for (; f; f = f.sibling) {
          if ((f.tag === 0 || f.tag === 15) && f.flags & 1) {
            const el = firstHost(f);
            if (el && el.getAttribute && el.getAttribute("data-testid") === "room-card") window.__cardRenders++;
          }
          // A subtree React skipped keeps its old fibers (and their old flags): not this commit's.
          if (f.child && (!f.alternate || f.child !== f.alternate.child)) walk(f.child);
        }
      };
      window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
        isDisabled: false,
        supportsFiber: true,
        renderers: new Map(),
        inject(r) {
          this.renderers.set(1, r);
          return 1;
        },
        onCommitFiberRoot(_id, root) {
          walk(root.current.child);
        },
        onCommitFiberUnmount() {},
        onPostCommitFiberRoot() {},
        onScheduleFiberRoot() {},
        checkDCE() {},
      };
      const seen = () => {
        const n = document.querySelectorAll('[data-testid="room-card"]').length;
        if (n >= want && window.__listAt === undefined) window.__listAt = performance.now();
        if (document.querySelectorAll('[data-testid="room-card-art"]').length >= want && window.__artAt === undefined) window.__artAt = performance.now();
      };
      new MutationObserver((recs) => {
        window.__mut += recs.length;
        seen();
      }).observe(document, { childList: true, subtree: true, attributes: true, characterData: true });
    }, ROOMS);
    const page = await ctx.newPage();
    const cdp = await ctx.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", { offline: false, ...slow4g });
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });
    await cdp.send("Performance.enable");
    await page.goto(`${SITE}/rooms/`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => window.__artAt !== undefined, null, { timeout: 120_000 });
    const first = await page.evaluate(() => ({ listAt: window.__listAt, artAt: window.__artAt, loadCardRenders: window.__cardRenders }));
    await delay(1000);
    const metrics = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
    const artBefore = asked.art;
    const refresh = [];
    for (let r = 0; r < refreshes; r++) {
      tick++;
      const lists = asked.list;
      const m0 = await metrics();
      const [mut0, cr0] = await page.evaluate(() => [window.__mut, window.__cardRenders]);
      await page.getByTestId("rooms-refresh").click();
      while (asked.list === lists) await delay(20);
      // The answer, React's work and the spin (700 ms) settle.
      await delay(rtt + 1500);
      const m1 = await metrics();
      const [mut1, cr1] = await page.evaluate(() => [window.__mut, window.__cardRenders]);
      const d = (k) => (m1[k] - m0[k]) * 1000;
      refresh.push({ script: d("ScriptDuration"), style: d("RecalcStyleDuration"), layout: d("LayoutDuration"), task: d("TaskDuration"), mutations: mut1 - mut0, cardRenders: cr1 - cr0 });
    }
    results.push({ ...first, artAsks: artBefore, artAsksOnRefresh: asked.art - artBefore, refresh });
    await ctx.close();
  }
} finally {
  await browser.close();
}

const stat = (xs) => {
  const s = xs.filter((x) => typeof x === "number").sort((a, b) => a - b);
  if (!s.length) return "n/a";
  const med = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  return `${med.toFixed(0)} (${s[0].toFixed(0)}-${s[s.length - 1].toFixed(0)})`;
};
const rf = results.flatMap((r) => r.refresh);
if (args.includes("--json")) console.log(JSON.stringify(results));
console.log(`rooms page ${path.relative(repo, pageFile)}: ${ROOMS} rooms, ${GAMES} games, CPU ${cpu}x, slow4g + hub RTT ${rtt} ms, ${runs} runs × ${refreshes} refreshes`);
console.log(`  whole list drawn ms ${stat(results.map((r) => r.listAt))} | covers drawn ms ${stat(results.map((r) => r.artAt))} | cover asks per load ${stat(results.map((r) => r.artAsks))}, on refresh ${stat(results.map((r) => r.artAsksOnRefresh))}`);
console.log(`  refresh: main thread task ms ${stat(rf.map((x) => x.task))} | script ms ${stat(rf.map((x) => x.script))} | style ms ${stat(rf.map((x) => x.style))} | layout ms ${stat(rf.map((x) => x.layout))} | DOM mutations ${stat(rf.map((x) => x.mutations))} | cards drawn again ${stat(rf.map((x) => x.cardRenders))}`);
console.log(`  cards drawn while the list loaded ${stat(results.map((r) => r.loadCardRenders))}`);
