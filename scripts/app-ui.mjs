#!/usr/bin/env node
// Drives the PS5Upload web UI headless, for an agent or a test run with no human at the screen:
// open a route, run a list of steps (click, type, wait, screenshot), and print one JSON report
// with each step's result, the final URL, the visible text, the test ids on screen, the page's
// console errors and the screenshot paths. Exit code 1 when a step fails, 2 on bad arguments.
//
// Where the UI comes from:
//   - an engine built with the web UI (the Docker image, or PS5UPLOAD_WEBUI_DIR) serves it at its
//     own root: `--url http://<engine>:19113`.
//   - the desktop engine has no web UI (its `/` is a small status page). Then the script serves a
//     built bundle (`npm run build:vite` in client/) itself on a free local port and passes the
//     engine's own paths (/api, /ws, ...) through to `--url`. It does this on its own when `--url`
//     does not answer with the app; `--dist <dir>` forces it.
//
// Nothing is clicked unless a step asks. Requests that change things (POST/PUT/PATCH/DELETE to
// the engine API) are refused unless `--allow-writes` is given, so looking around cannot install,
// delete, upload or change a setting by accident; the report lists what was refused.
//
// Usage:
//   node scripts/app-ui.mjs --route /games --steps '[{"wait_ms":1500},{"screenshot":"games"}]'
//   node scripts/app-ui.mjs --route /home --steps-file steps.json --out /tmp/ui-run
//
// Steps (a JSON array, run in order; each takes an optional "timeout" in ms):
//   {"goto":"/files"}             go to another route of the app
//   {"click":"<testid>"}          click the element with data-testid=<testid> (the first visible)
//   {"click_text":"Install"}      click a button, link or tab with this name, else any element
//                                 whose text matches; add "exact": true for an exact match
//   {"click_css":"a[href='/games']"}  click by CSS selector
//   {"fill":["<testid>","text"]}  type into an input (by test id)
//   {"press":"Enter"}             press a key on the focused element
//   {"wait_ms":500}               wait
//   {"wait_for":"<testid>"}       wait until the test id is visible
//   {"wait_text":"Done"}          wait until the text is visible
//   {"screenshot":"name"}         save <out>/<name>.png ("full": true for the whole page)
//   {"text":"<testid>"}           record the visible text of one element in the step result

import { createRequire } from "node:module";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const clientDir = path.resolve(here, "../client");

const TEXT_LIMIT = 4000;
const TESTID_LIMIT = 150;
const DEFAULT_TIMEOUT = 10_000;
// The engine's own paths, passed through when this script serves the bundle.
const ENGINE_PREFIXES = [
  "/api",
  "/ws",
  "/app-icon",
  "/join",
  "/pad",
  "/share",
  "/pkg-host",
  "/rp-player",
  "/mcp",
  "/ping",
];
const MIME = {
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".html": "text/html; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".md": "text/markdown",
  ".wasm": "application/wasm",
  ".txt": "text/plain",
};

function usage(msg) {
  if (msg) process.stderr.write(`app-ui: ${msg}\n`);
  process.stderr.write(
    "usage: node scripts/app-ui.mjs [--url http://127.0.0.1:19113] [--route /home]\n" +
      "         [--steps '<json>' | --steps-file <file>] [--out <dir>] [--width 1440] [--height 900]\n" +
      "         [--headed] [--dist <client/dist>] [--allow-writes] [--storage '<json object>']\n" +
      "         [--settle-ms 1500] [--text-from main|body|<css>]\n",
  );
  process.exit(2);
}

function parseArgs(argv) {
  const o = {
    url: "http://127.0.0.1:19113",
    route: "/",
    steps: [],
    out: null,
    width: 1440,
    height: 900,
    headed: false,
    dist: null,
    allowWrites: false,
    storage: null,
    settleMs: 1500,
    textFrom: "main",
  };
  const need = (i) => {
    if (i + 1 >= argv.length) usage(`${argv[i]} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "--url": o.url = need(i).replace(/\/+$/, ""); i++; break;
      case "--route": o.route = need(i); i++; break;
      case "--steps": o.steps = parseJson(need(i), "--steps"); i++; break;
      case "--steps-file": o.steps = parseJson(fs.readFileSync(need(i), "utf8"), "--steps-file"); i++; break;
      case "--out": o.out = path.resolve(need(i)); i++; break;
      case "--width": o.width = Number(need(i)); i++; break;
      case "--height": o.height = Number(need(i)); i++; break;
      case "--headed": o.headed = true; break;
      case "--dist": o.dist = path.resolve(need(i)); i++; break;
      case "--allow-writes": o.allowWrites = true; break;
      case "--storage": o.storage = parseJson(need(i), "--storage"); i++; break;
      case "--settle-ms": o.settleMs = Number(need(i)); i++; break;
      case "--text-from": o.textFrom = need(i); i++; break;
      case "-h": case "--help": usage();
      default: usage(`unknown option ${a}`);
    }
  }
  if (!Array.isArray(o.steps)) usage("steps must be a JSON array");
  if (o.storage !== null && (typeof o.storage !== "object" || Array.isArray(o.storage)))
    usage("--storage must be a JSON object of key -> value");
  if (!Number.isFinite(o.width) || !Number.isFinite(o.height)) usage("bad --width/--height");
  if (!o.route.startsWith("/")) o.route = `/${o.route}`;
  return o;
}

function parseJson(text, what) {
  try {
    return JSON.parse(text);
  } catch (e) {
    usage(`${what} is not valid JSON: ${e.message}`);
  }
}

function loadPlaywright() {
  const req = createRequire(path.join(clientDir, "package.json"));
  for (const name of ["playwright", "@playwright/test", "playwright-core"]) {
    try {
      const mod = req(name);
      if (mod.chromium) return mod;
    } catch {
      // try the next one
    }
  }
  usage(`playwright not found under ${clientDir}/node_modules; run npm ci --ignore-scripts in client/`);
}

// Does this address serve the app itself (the bundle's shell), or something else?
async function servesApp(base) {
  try {
    const res = await fetch(`${base}/`, { signal: AbortSignal.timeout(5000) });
    const body = await res.text();
    return res.ok && body.includes('id="root"');
  } catch {
    return false;
  }
}

// Serve dist/ on a free loopback port, passing the engine's own paths through to `engine`.
function serveBundle(dist, engine) {
  const target = new URL(engine);
  const isEngine = (p) => ENGINE_PREFIXES.some((x) => p === x || p.startsWith(`${x}/`) || p.startsWith(`${x}?`));
  const forward = (req, res) => {
    const up = http.request(
      {
        host: target.hostname,
        port: target.port || 80,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, host: target.host },
      },
      (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      },
    );
    up.on("error", (e) => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end(`engine unreachable: ${e.message}`);
    });
    req.pipe(up);
  };
  const server = http.createServer((req, res) => {
    const p = new URL(req.url ?? "/", "http://x").pathname;
    if (isEngine(p)) return forward(req, res);
    let file;
    try {
      file = path.join(dist, decodeURIComponent(p));
    } catch {
      file = dist;
    }
    if (!file.startsWith(dist) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      file = path.join(dist, "index.html"); // a route of the app
    }
    res.writeHead(200, {
      "content-type": MIME[path.extname(file)] ?? "application/octet-stream",
      "cache-control": "no-store",
    });
    fs.createReadStream(file).pipe(res);
  });
  // Websockets (live events, Remote Play) go straight through.
  server.on("upgrade", (req, sock, head) => {
    const up = net.connect(Number(target.port || 80), target.hostname, () => {
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i];
        lines.push(`${k}: ${k.toLowerCase() === "host" ? target.host : req.rawHeaders[i + 1]}`);
      }
      up.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head?.length) up.write(head);
      sock.pipe(up).pipe(sock);
    });
    up.on("error", () => sock.destroy());
    sock.on("error", () => up.destroy());
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

const byTestId = (page, id) => page.locator(`[data-testid="${String(id).replace(/["\\]/g, "\\$&")}"]`);

// The first visible match, so a list of rows sharing an id clicks the one on screen.
async function firstVisible(loc, timeout) {
  const visible = loc.locator("visible=true").first();
  await visible.waitFor({ state: "visible", timeout });
  return visible;
}

async function clickText(page, text, exact, timeout) {
  const deadline = Date.now() + timeout;
  const roles = ["button", "link", "tab", "menuitem", "option", "checkbox", "radio", "switch"];
  while (true) {
    for (const role of roles) {
      const loc = page.getByRole(role, { name: text, exact }).locator("visible=true").first();
      if ((await loc.count()) > 0) return loc.click({ timeout: Math.max(1000, deadline - Date.now()) });
    }
    const loc = page.getByText(text, { exact }).locator("visible=true").first();
    if ((await loc.count()) > 0) return loc.click({ timeout: Math.max(1000, deadline - Date.now()) });
    if (Date.now() > deadline) throw new Error(`no visible element named or showing "${text}"`);
    await page.waitForTimeout(200);
  }
}

async function runStep(page, step, ctx) {
  const timeout = Number(step.timeout) || DEFAULT_TIMEOUT;
  const result = {};
  if ("goto" in step) {
    await page.goto(ctx.base + (String(step.goto).startsWith("/") ? step.goto : `/${step.goto}`), {
      waitUntil: "domcontentloaded",
      timeout,
    });
    await page.waitForTimeout(ctx.settleMs);
  } else if ("click" in step) {
    await (await firstVisible(byTestId(page, step.click), timeout)).click({ timeout });
  } else if ("click_text" in step) {
    await clickText(page, String(step.click_text), step.exact === true, timeout);
  } else if ("click_css" in step) {
    await (await firstVisible(page.locator(String(step.click_css)), timeout)).click({ timeout });
  } else if ("fill" in step) {
    if (!Array.isArray(step.fill) || step.fill.length !== 2) throw new Error('fill takes ["<testid>", "text"]');
    await (await firstVisible(byTestId(page, step.fill[0]), timeout)).fill(String(step.fill[1]), { timeout });
  } else if ("press" in step) {
    await page.keyboard.press(String(step.press));
  } else if ("wait_ms" in step) {
    await page.waitForTimeout(Number(step.wait_ms) || 0);
  } else if ("wait_for" in step) {
    await firstVisible(byTestId(page, step.wait_for), timeout);
  } else if ("wait_text" in step) {
    await page.getByText(String(step.wait_text)).locator("visible=true").first().waitFor({ state: "visible", timeout });
  } else if ("screenshot" in step) {
    const name = String(step.screenshot || `shot-${ctx.shots.length + 1}`).replace(/[^\w.-]+/g, "_");
    const file = path.join(ctx.out, `${name}.png`);
    await page.screenshot({ path: file, fullPage: step.full === true, timeout });
    ctx.shots.push(file);
    result.path = file;
  } else if ("text" in step) {
    const el = await firstVisible(byTestId(page, step.text), timeout);
    result.text = bound((await el.innerText()).trim(), TEXT_LIMIT);
  } else {
    throw new Error(`unknown step ${JSON.stringify(step)}`);
  }
  return result;
}

function bound(s, n) {
  return s.length > n ? `${s.slice(0, n)}... [${s.length - n} more chars]` : s;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const { chromium } = loadPlaywright();

  let server = null;
  let base = o.url;
  let mode = "engine";
  let dist = o.dist;
  if (!dist && !(await servesApp(o.url))) {
    const built = path.join(clientDir, "dist");
    if (!fs.existsSync(path.join(built, "index.html")))
      usage(`${o.url} does not serve the web UI and there is no build at ${built}; run npm run build:vite in client/, or pass --dist`);
    dist = built;
  }
  if (dist) {
    if (!fs.existsSync(path.join(dist, "index.html"))) usage(`no index.html in ${dist}`);
    server = await serveBundle(dist, o.url);
    base = `http://127.0.0.1:${server.address().port}`;
    mode = "bundle";
  }

  const madeOut = !o.out;
  const out = o.out ?? fs.mkdtempSync(path.join(os.tmpdir(), "app-ui-"));
  fs.mkdirSync(out, { recursive: true });

  const report = {
    ok: true,
    mode,
    app_url: base,
    engine: o.url,
    ...(dist ? { dist } : {}),
    out,
    ...(madeOut ? { out_is_new_temp_dir: true } : {}),
    route: o.route,
    steps: [],
    final_url: null,
    title: null,
    visible_text: null,
    testids: [],
    console_errors: [],
    page_errors: [],
    failed_requests: [],
    blocked_writes: [],
    screenshots: [],
  };

  const browser = await chromium.launch({
    headless: !o.headed,
    // Never through the computer's speakers: some screens play sound.
    args: ["--mute-audio"],
  });
  let exit = 0;
  try {
    const context = await browser.newContext({ viewport: { width: o.width, height: o.height } });
    // The app pauses its pollers on a hidden page; a headless page must count as on screen.
    await context.addInitScript((storage) => {
      try {
        Object.defineProperty(document, "hidden", { get: () => false });
        Object.defineProperty(document, "visibilityState", { get: () => "visible" });
      } catch {
        // already defined
      }
      if (storage) {
        try {
          for (const [k, v] of Object.entries(storage))
            localStorage.setItem(k, typeof v === "string" ? v : JSON.stringify(v));
        } catch {
          // storage refused
        }
      }
    }, o.storage);
    if (!o.allowWrites) {
      await context.route(
        (u) => u.pathname.startsWith("/api/") || u.pathname === "/api",
        (route) => {
          const req = route.request();
          if (["GET", "HEAD", "OPTIONS"].includes(req.method())) return route.continue();
          const u = new URL(req.url());
          report.blocked_writes.push(`${req.method()} ${u.pathname}`);
          return route.fulfill({
            status: 403,
            contentType: "application/json",
            headers: { "x-app-ui-refused": "1" },
            body: JSON.stringify({ error: "refused by app-ui (read-only run; pass --allow-writes)" }),
          });
        },
      );
    }
    const page = await context.newPage();
    page.on("console", (m) => {
      // A failed load is listed with its address in failed_requests instead.
      if (m.text().startsWith("Failed to load resource")) return;
      if (m.type() === "error" && report.console_errors.length < 50)
        report.console_errors.push(bound(m.text(), 500));
    });
    page.on("response", (r) => {
      if (r.status() < 400 || report.failed_requests.length >= 50) return;
      if (r.headers()["x-app-ui-refused"]) return; // listed in blocked_writes
      const u = new URL(r.url());
      report.failed_requests.push(`${r.status()} ${r.request().method()} ${u.pathname}`);
    });
    page.on("pageerror", (e) => {
      if (report.page_errors.length < 50) report.page_errors.push(bound(String(e?.message ?? e), 500));
    });

    const ctx = { base, out, shots: report.screenshots, settleMs: o.settleMs };
    try {
      await page.goto(base + o.route, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.locator("#root *").first().waitFor({ state: "attached", timeout: 15_000 });
      await page.waitForTimeout(o.settleMs);
      report.steps.push({ step: { open: o.route }, ok: true });
    } catch (e) {
      report.steps.push({ step: { open: o.route }, ok: false, error: String(e?.message ?? e).split("\n")[0] });
      report.ok = false;
    }

    if (report.ok) {
      for (const step of o.steps) {
        const t0 = Date.now();
        try {
          const r = await runStep(page, step, ctx);
          report.steps.push({ step, ok: true, ms: Date.now() - t0, ...r });
        } catch (e) {
          report.steps.push({ step, ok: false, ms: Date.now() - t0, error: String(e?.message ?? e).split("\n")[0] });
          report.ok = false;
          // A picture of the moment it failed.
          try {
            const file = path.join(out, `failed-step-${report.steps.length - 1}.png`);
            await page.screenshot({ path: file });
            report.screenshots.push(file);
          } catch {
            // the page is gone
          }
          break;
        }
      }
    }

    try {
      report.final_url = page.url();
      report.title = await page.title();
      // The screen's own content when it has a main region (the sidebar repeats on every page).
      const text = await page.evaluate((scope) => {
        const el = (scope && document.querySelector(scope)) || document.body;
        return el?.innerText ?? "";
      }, o.textFrom);
      report.visible_text = bound(text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim(), TEXT_LIMIT);
      report.testids = await page.evaluate((limit) => {
        const seen = new Set();
        for (const el of document.querySelectorAll("[data-testid]")) {
          const r = el.getBoundingClientRect();
          const st = getComputedStyle(el);
          if (r.width > 0 && r.height > 0 && st.visibility !== "hidden" && st.display !== "none")
            seen.add(el.getAttribute("data-testid"));
          if (seen.size >= limit) break;
        }
        return [...seen];
      }, TESTID_LIMIT);
    } catch (e) {
      report.page_errors.push(`could not read the page: ${String(e?.message ?? e).split("\n")[0]}`);
    }
    await context.close();
  } finally {
    await browser.close();
    if (server) {
      server.closeAllConnections?.();
      server.close();
    }
  }
  if (!report.ok) exit = 1;
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exit(exit);
}

main().catch((e) => {
  process.stderr.write(`app-ui: ${e?.stack ?? e}\n`);
  process.exit(1);
});
