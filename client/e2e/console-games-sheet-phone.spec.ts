import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";

// A game's details on the helper's own page from a 360 px phone (#1017), the helper's API stood in
// for. Needs `npm run build:console` first. The sheet kept two columns (details beside actions) on a
// phone, and the title id broke anywhere: "CUSA0651" with "1" on the next line.

const ORIGIN = "http://console.test";
const G = 1024 ** 3;

test.use({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });

const dir = (name: string) => ({ name, kind: "dir", size: 0, mtime: 0 });

test("a game's sheet is one column on a phone, its title id on one line", async ({ page }) => {
  const errors: string[] = [];
  await page.addInitScript(() => localStorage.setItem("ps5upload.console.tourSeen", "1"));
  page.on("pageerror", (e) => errors.push(e.message));
  const html = readFileSync(resolve(process.cwd(), "dist-console/index.html"), "utf8");
  await page.route(`${ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (!url.pathname.startsWith("/api/")) {
      if (url.pathname === "/" || url.pathname.endsWith(".html")) return route.fulfill({ contentType: "text/html", body: html });
      return route.fulfill({ status: 404, body: "" });
    }
    const json = (body: unknown) => route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
    const body = (route.request().postDataJSON() ?? {}) as { path?: string };
    switch (url.pathname) {
      case "/api/token":
        return json({ token: "test" });
      case "/api/status":
        return json({ version: "13.1.8", firmware: "12.40", model: "CFI-1215A", temp_c: 54, running: null, tz_min: 0 });
      case "/api/volumes":
        return json({ volumes: [{ path: "/data", mount_from: "/dev/ssd0.user", total_bytes: 800 * G, free_bytes: 163 * G, writable: true }] });
      case "/api/fs/list":
        return json({ entries: body.path === "/user/appmeta" || body.path === "/user/app" ? [dir("CUSA06511")] : [], path: body.path ?? "", truncated: false });
      case "/api/apps/info":
        return json({ apps: { CUSA06511: { ok: true, rows: [{ key: "#_size", val: String(Math.round(18.8 * G)) }] } } });
      default:
        return json({});
    }
  });
  await page.goto(`${ORIGIN}/`);
  await page.locator('[data-rail-id="games"]').click({ timeout: 20_000 });
  await page.locator('[data-action="games-view-installed"]').click();
  await page.locator('[data-title-id="CUSA06511"]').first().click({ timeout: 20_000 });
  const sheet = page.locator(".cw-game-sheet");
  await expect(sheet).toBeVisible();

  // One column: the actions under the details, never beside them.
  const cols = await sheet.locator(".cw-game-sheet-body").evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length);
  expect(cols).toBe(1);
  const details = (await sheet.locator(".cw-game-sheet-body > div").first().boundingBox())!;
  const actions = (await sheet.locator(".cw-sheet-items").boundingBox())!;
  expect(actions.y).toBeGreaterThanOrEqual(details.y + details.height - 1);

  // The title id on one line, whole.
  const id = sheet.locator("dd", { hasText: "CUSA06511" });
  const lines = await id.evaluate((el) => {
    const r = document.createRange();
    r.selectNodeContents(el);
    return new Set(Array.from(r.getClientRects()).map((x) => Math.round(x.top))).size;
  });
  expect(lines).toBe(1);
  // Nothing past the phone's edge.
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  expect(errors).toEqual([]);
});
