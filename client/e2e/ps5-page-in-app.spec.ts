import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";

// #1226: in the Android app, Games and Files can be the PS5's own page. The app and the helper's
// page are two sites here, as on a phone, and the page carries the header the helper really sends:
// only the app may frame it. The app is its production build under its own security policy. Needs
// `npm run build:console` and `npm run build:vite` first.

const APP = "http://tauri.localhost";
/** The production build (playwright.config.ts, serve-dist-csp.mjs). */
const BUILT = `http://127.0.0.1:${(Number(process.env.PS5UPLOAD_VITE_PORT) || 14470) + 2}`;
/** Where the app's engine puts the page (ps5_page_relay.rs). */
const PS5 = "http://127.0.0.1:9180";
const SOURCE = readFileSync(resolve(process.cwd(), "../payload/src/webui_api.c"), "utf8");
const VERSION = (JSON.parse(readFileSync(resolve(process.cwd(), "package.json"), "utf8")) as { version: string }).version;
const FRAME_RULE = /frame-ancestors [^\\"]+/.exec(SOURCE)![0];

test.use({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
  userAgent:
    "Mozilla/5.0 (Linux; Android 16; Pixel 10 Pro XL) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/140.0.0.0 Mobile Safari/537.36",
});

/** `version`: the helper's; the page's own unless said (a helper serves its own page). */
async function ps5(page: Page, version = VERSION) {
  const html = readFileSync(resolve(process.cwd(), "dist-console/index.html"), "utf8");
  await page.route(`${PS5}/**`, (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/")
      return route.fulfill({
        contentType: "text/html",
        headers: { "content-security-policy": FRAME_RULE, "x-frame-options": "DENY" },
        body: html,
      });
    const bodies: Record<string, unknown> = {
      "/api/token": { token: "test", version },
      "/api/status": { version, firmware: "13.60", temp_c: 54, running: null, tz_min: 0 },
      "/api/fs/list": { entries: [{ name: "from-the-ps5", kind: "dir", size: 0, mtime: 1 }], path: "/data", truncated: false },
    };
    return route.fulfill({ contentType: "application/json", body: JSON.stringify(bodies[url.pathname] ?? {}) });
  });
}

/** The Android app at its own address, with a fake engine. `lan`: the page is open to the network. */
async function app(page: Page, opts: { on: boolean; lan: boolean }) {
  const asked: unknown[] = [];
  let lan = opts.lan;
  await page.addInitScript(
    ({ on }) => {
      const w = window as unknown as Record<string, unknown>;
      // The page's own first-run tour must not show here: it is about the TV (the tests below
      // would be stopped by it).
      if (window.location.hostname !== "tauri.localhost") return;
      let id = 0;
      w.__TAURI_INTERNALS__ = {
        invoke: async (cmd: string) =>
          cmd === "payload_check"
            ? { ok: true, reachable: true, engine: true, status: { version: "13.1.39", instance_id: 1, ucred_elevated: true } }
            : null,
        transformCallback: () => ++id,
        unregisterCallback: () => {},
        convertFileSrc: (p: string) => p,
        metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
        plugins: {},
      };
      w.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
      window.localStorage.setItem("ps5upload.host", "192.168.0.5");
      if (on) window.localStorage.setItem("ps5upload.ps5Pages", "1");
    },
    { on: opts.on },
  );
  await page.route(
    (u) => u.hostname === "127.0.0.1" && u.port !== "9180" && u.pathname.startsWith("/api/"),
    (route) => {
      const url = new URL(route.request().url());
      const headers = { "access-control-allow-origin": APP, "access-control-allow-headers": "*" };
      const json = (b: unknown) => route.fulfill({ headers, contentType: "application/json", body: JSON.stringify(b) });
      if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers });
      if (url.pathname === "/api/version") return json({ version: "13.1.39", caps: {} });
      if (url.pathname === "/api/ps5/status") return json({ version: "13.1.39", instance_id: 1, ucred_elevated: true });
      if (url.pathname === "/api/ps5/minion/tile") {
        const b = route.request().postDataJSON() as { lan?: boolean };
        asked.push(b);
        if (b.lan !== undefined) lan = b.lan;
        return json({ supported: true, tile: true, tile_busy: false, tile_failed: false, enabled: true, lan, saved: true, port: 9180 });
      }
      if (url.pathname === "/api/ps5/minion/relay") return json({ ok: true, url: `${PS5}/` });
      return json({});
    },
  );
  await page.route(`${APP}/**`, async (route) => {
    const u = new URL(route.request().url());
    await route.fulfill({ response: await route.fetch({ url: `${BUILT}${u.pathname}${u.search}` }) });
  });
  return asked;
}

test("Files shows the PS5's page at Files, and Back to the app leaves it", async ({ page }) => {
  await ps5(page);
  await app(page, { on: true, lan: true });
  await page.goto(`${APP}/files`, { waitUntil: "domcontentloaded" });
  const box = page.getByTestId("ps5-page");
  await expect(box).toBeVisible({ timeout: 30_000 });
  const inside = page.frameLocator("iframe");
  await expect(inside.locator('[data-rail-id="files"][aria-current="page"]')).toBeVisible({ timeout: 20_000 });
  await expect(box.getByText("Opening the PS5's page")).toBeHidden();
  // Over the app's own header: its bar takes the press.
  await page.waitForTimeout(500);
  const bar = (await box.getByRole("button", { name: "Use the app's screen" }).boundingBox())!;
  expect(
    await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('[data-testid="ps5-page"]') !== null, [bar.x + bar.width / 2, bar.y + bar.height / 2]),
  ).toBe(true);
  await page.screenshot({ path: test.info().outputPath("page.png") });
  await page.screenshot({ path: test.info().outputPath("bar.png") });
  // Another section, then the phone's Back: the page steps back inside itself, not out of the app.
  await inside.locator('[data-rail-id="saves"]').click();
  await expect(inside.locator('[data-rail-id="saves"][aria-current="page"]')).toBeVisible();
  await page.waitForTimeout(300);
  await page.evaluate(() => window.history.back());
  await expect(inside.locator('[data-rail-id="files"][aria-current="page"]')).toBeVisible();
  await expect(box).toBeVisible();
  // Away (the arrow) it is out of sight, and opens again from its tab.
  await box.getByRole("button", { name: "PS5Upload" }).click();
  await expect(box).toBeHidden();
  await page.locator("[data-bottom-nav]").getByRole("link", { name: "Files" }).click();
  await expect(inside.locator('[data-rail-id="files"][aria-current="page"]')).toBeVisible({ timeout: 20_000 });
  // The app's own screen, for this visit.
  await box.getByRole("button", { name: "Use the app's screen" }).click();
  await expect(box).toBeHidden();
  await expect(page.locator("iframe")).toHaveCount(0);
});

test("a page the phone kept from an older helper loads the new one, still at Files", async ({ page }) => {
  await ps5(page, "99.0.0");
  await app(page, { on: true, lan: true });
  await page.goto(`${APP}/files`, { waitUntil: "domcontentloaded" });
  await expect.poll(() => page.frames()[1]?.url() ?? "", { timeout: 30_000 }).toContain("cw_fresh=99.0.0#app&open=files");
  await expect(page.frameLocator("iframe").locator('[data-rail-id="files"][aria-current="page"]')).toBeVisible({ timeout: 20_000 });
});

test("closed to the network: nothing is opened up until the person says so", async ({ page }) => {
  await ps5(page);
  const asked = await app(page, { on: true, lan: false });
  await page.goto(`${APP}/games`, { waitUntil: "domcontentloaded" });
  const box = page.getByTestId("ps5-page");
  await expect(box.getByText("isn't open to this phone yet")).toBeVisible({ timeout: 30_000 });
  await expect(page.locator("iframe")).toHaveCount(0);
  expect(asked.some((b) => (b as { lan?: boolean }).lan !== undefined)).toBe(false);
  await box.getByRole("button", { name: "Turn it on" }).click();
  await expect(page.frameLocator("iframe").locator('[data-rail-id="games"][aria-current="page"]')).toBeVisible({ timeout: 20_000 });
});

test("off, as it comes: the app's own screens", async ({ page }) => {
  await ps5(page);
  await app(page, { on: false, lan: true });
  await page.goto(`${APP}/files`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3000);
  await expect(page.getByTestId("ps5-page")).toHaveCount(0);
});

test("no other site can frame the PS5's page", async ({ page }) => {
  await ps5(page);
  for (const site of ["http://evil.example", "http://localhost.evil.example", "http://tauri.localhost:8080"]) {
    await page.route(`${site}/**`, (route) =>
      route.fulfill({ contentType: "text/html", body: `<iframe src="${PS5}/#app&open=files"></iframe>` }),
    );
    await page.goto(`${site}/`);
    await page.waitForTimeout(1000);
    await expect(page.frameLocator("iframe").locator("[data-rail-id]"), site).toHaveCount(0);
  }
});
