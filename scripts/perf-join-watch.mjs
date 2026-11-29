#!/usr/bin/env node
// What the guest page (/join, the engine's join_page.html) costs while a viewer watches, beside a
// player: headless Chromium (client/node_modules, Playwright), CPU slowed 4x, a fake engine that
// lets the guest in (as a viewer, or as Player 2) and sends a 320x240 30 fps H.264 picture the
// whole time. A controller is connected in both (a viewer's must be left alone).
//
//   node scripts/perf-join-watch.mjs [--seconds 60] [--runs 3] [--cpu 4] [--roles viewer,player]
//
// Over the measured seconds: the main thread's busy time, script time and the JS heap at the end,
// and what the page did for input: animation-frame callbacks, controller reads (getGamepads),
// controller frames sent, timers left running.
import { createRequire } from "node:module";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const repo = path.resolve(import.meta.dirname, "..");
const require = createRequire(path.join(repo, "client", "package.json"));
const { chromium } = require("@playwright/test");

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const seconds = Number(opt("seconds", "60"));
const runs = Number(opt("runs", "3"));
const cpu = Number(opt("cpu", "4"));
const roles = opt("roles", "viewer,player").split(",");
const pageFile = path.resolve(repo, opt("page", "engine/crates/ps5upload-engine/src/join_page.html"));
const html = fs.readFileSync(pageFile);
const INVITE = "00112233445566778899aabbccddeeff";
const WATCHING = { paused: false, why: null, talk: false };

const server = http.createServer((req, res) => {
  const p = new URL(req.url, "http://x").pathname;
  if (p === "/join") return res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
  if (p === "/blank") return res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>x</title>");
  if (p === "/api/join/preview") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ proto: 2, caps: ["rooms", "viewers"], room: { viewers: [0, 2] } }));
  res.writeHead(404).end();
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ args: ["--mute-audio"] });
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/** One second of 320x240 H.264 as the engine forwards it (kind 0 header, kind 1 frames). */
async function makeStream(page) {
  return page.evaluate(async () => {
    const aus = [];
    const enc = new VideoEncoder({ output: (c) => { const d = new Uint8Array(c.byteLength); c.copyTo(d); aus.push(d); }, error: (e) => { throw e; } });
    enc.configure({ codec: "avc1.42001f", width: 320, height: 240, framerate: 30, avc: { format: "annexb" } });
    const cv = new OffscreenCanvas(320, 240);
    const g = cv.getContext("2d");
    for (let i = 0; i < 30; i++) {
      g.fillStyle = `hsl(${i * 12}, 80%, 50%)`;
      g.fillRect(0, 0, 320, 240);
      const f = new VideoFrame(cv, { timestamp: Math.round((i * 1e6) / 30) });
      enc.encode(f, { keyFrame: i === 0 });
      f.close();
    }
    await enc.flush();
    const first = aus[0];
    let idr = 0;
    for (let i = 0; i + 3 < first.length; i++) {
      if (first[i] === 0 && first[i + 1] === 0 && first[i + 2] === 1 && (first[i + 3] & 0x1f) === 5) {
        idr = i > 0 && first[i - 1] === 0 ? i - 1 : i;
        break;
      }
    }
    const msg = (kind, d) => [kind, ...d];
    return [msg(0, first.subarray(0, idr)), msg(1, first.subarray(idr)), ...aus.slice(1).map((a) => msg(1, a))];
  });
}

const results = [];
try {
  for (let run = 0; run < runs; run++) {
    for (const role of roles) {
      const ctx = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: "en" });
      await ctx.addInitScript(() => {
        localStorage.setItem("ps5upload.openIn", "browser");
        const c = { raf: 0, pads: 0, intervals: new Set() };
        window.__count = c;
        const raf = window.requestAnimationFrame.bind(window);
        window.requestAnimationFrame = (cb) => raf((t) => { c.raf++; cb(t); });
        const si = window.setInterval.bind(window);
        const ci = window.clearInterval.bind(window);
        window.setInterval = (fn, ms, ...a) => { const id = si(fn, ms, ...a); c.intervals.add(`${id}:${ms}`); return id; };
        window.clearInterval = (id) => { for (const k of c.intervals) if (k.startsWith(`${id}:`)) c.intervals.delete(k); ci(id); };
        const state = { buttons: new Array(17).fill(0), axes: [0, 0, 0, 0] };
        navigator.getGamepads = () => {
          c.pads++;
          return [{ id: "Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 0ce6)", index: 0, connected: true, mapping: "standard", timestamp: performance.now(), axes: [...state.axes], buttons: state.buttons.map((v) => ({ pressed: v > 0.5, touched: v > 0, value: v })), vibrationActuator: null }];
        };
      });
      const page = await ctx.newPage();
      await page.goto(`${base}/blank`);
      const stream = await makeStream(page);
      let padFrames = 0;
      let socket = null;
      await page.routeWebSocket(/\/api\/join\/ws/, (ws) => {
        socket = ws;
        ws.onMessage((m) => {
          if (typeof m !== "string") return void padFrames++;
          const v = JSON.parse(m);
          if (v.ping !== undefined) return void ws.send(JSON.stringify({ pong: v.ping }));
          if (!v.hello) return;
          if (role === "viewer") {
            ws.send(JSON.stringify({ stage: "joined", role: "viewer", player: 0, token: "T", hevc: false, viewer: WATCHING }));
            ws.send(JSON.stringify({ status: { player: 0, role: "viewer", viewer: WATCHING, state: "watching", rtt_ms: 12, host: "Ann" } }));
          } else {
            ws.send(JSON.stringify({ stage: "joined", player: 2, token: "T", hevc: false }));
            ws.send(JSON.stringify({ status: { player: 2, state: "playing", rtt_ms: 12, host: "Ann" } }));
          }
        });
      });
      await page.goto(`${base}/join#i=${INVITE}&n=Ann`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("join-name").fill("Ben");
      await page.getByTestId(role === "viewer" ? "join-watch" : "join-go").click({ timeout: 30_000 });
      while (!socket) await delay(50);
      // The picture: 30 frames a second, a fresh start (header and keyframe) each second.
      let i = 0;
      const feed = setInterval(() => {
        try {
          socket.send(Buffer.from(stream[i % stream.length]));
          if (i % stream.length === 0) socket.send(Buffer.from(stream[1]));
        } catch {
          // Closed.
        }
        i = (i + 1) % stream.length || 2;
      }, 33);
      await page.getByTestId("join-stage-view").waitFor({ timeout: 30_000 });
      const cdp = await ctx.newCDPSession(page);
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });
      await cdp.send("Performance.enable");
      await delay(3000);
      const metrics = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
      const count = () => page.evaluate(() => ({ raf: window.__count.raf, pads: window.__count.pads, intervals: [...window.__count.intervals] }));
      const m0 = await metrics();
      const c0 = await count();
      const f0 = padFrames;
      await delay(seconds * 1000);
      const m1 = await metrics();
      const c1 = await count();
      clearInterval(feed);
      const dataRole = await page.getByTestId("join-stage-view").getAttribute("data-role");
      results.push({
        role,
        dataRole,
        busyPct: ((m1.TaskDuration - m0.TaskDuration) / seconds) * 100,
        scriptPct: ((m1.ScriptDuration - m0.ScriptDuration) / seconds) * 100,
        heapMiB: m1.JSHeapUsedSize / 1048576,
        rafPerS: (c1.raf - c0.raf) / seconds,
        padReadsPerS: (c1.pads - c0.pads) / seconds,
        padFramesPerS: (padFrames - f0) / seconds,
        intervals: c1.intervals,
      });
      await ctx.close();
    }
  }
} finally {
  await browser.close();
  server.close();
}

const stat = (xs, d = 1) => {
  const s = [...xs].sort((a, b) => a - b);
  const med = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  return `${med.toFixed(d)} (${s[0].toFixed(d)}-${s[s.length - 1].toFixed(d)})`;
};
if (args.includes("--json")) console.log(JSON.stringify(results));
console.log(`join page watching ${seconds} s, CPU ${cpu}x, ${runs} runs, 320x240 30 fps H.264`);
for (const role of roles) {
  const r = results.filter((x) => x.role === role);
  console.log(
    `  ${role.padEnd(6)} (${r[0]?.dataRole}) main thread busy % ${stat(r.map((x) => x.busyPct))} | script % ${stat(r.map((x) => x.scriptPct))} | heap MiB ${stat(r.map((x) => x.heapMiB))} | frames/s ${stat(r.map((x) => x.rafPerS))} | pad reads/s ${stat(r.map((x) => x.padReadsPerS))} | pad frames sent/s ${stat(r.map((x) => x.padFramesPerS), 2)}`,
  );
  console.log(`         timers running at the end: ${r[0]?.intervals.join(" ")}`);
}
