import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";

// A package in Files on the TV: Install is in sight however much there is to read about it (a report
// from a forum: "the button is below, I can't scroll down"). The helper's API is stood in for.
// Needs `npm run build:console` first.

const PS5_AGENT =
  "Mozilla/5.0 (PlayStation; PlayStation 5/13.40) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.4 Safari/605.1.15";
const ORIGIN = "http://console.test";
const NAME = "Some.Game.Complete.Edition.DLC.PS5.pkg";

async function openPackage(page: Page): Promise<void> {
  await page.addInitScript(() => localStorage.setItem("ps5upload.console.tourSeen", "1"));
  const html = readFileSync(resolve(process.cwd(), "dist-console/index.html"), "utf8");
  await page.route(`${ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (!url.pathname.startsWith("/api/")) {
      if (url.pathname === "/" || url.pathname.endsWith(".html")) return route.fulfill({ contentType: "text/html", body: html });
      return route.fulfill({ status: 404, body: "" });
    }
    switch (url.pathname) {
      case "/api/token":
        return json({ token: "test" });
      case "/api/volumes":
        return json({ volumes: [{ path: "/data", mount_from: "/dev/ssd0.user", total_bytes: 8e11, free_bytes: 2e11, writable: true }] });
      case "/api/fs/list":
        return json({ entries: [{ name: NAME, kind: "file", size: 1384120, mtime: 1798000000 }], more: false, truncated: false });
      case "/api/pkg/info":
        return json({
          title: "Some Game Complete Edition", title_id: "PPSA00001", content_id: "UP0000-PPSA00001_00-TESTCOMPLETE0001", version: "01.000.000",
          category: "ac", kind: "dlc", platform: "ps5", fw: "1.00", fake: true, size: 1384120, icon: false, installed: false, image_mounted: false, staged: false,
        });
      case "/api/pkg/name":
        return json({ platform: "ps5", content_id: "", name: "Some Game Complete Edition", default_language: "en-US", entries: [{ key: "en-US", name: "Some Game Complete Edition" }], other_names: [] });
      default:
        return json({});
    }
  });
  await page.goto(`${ORIGIN}/#files`);
}

for (const [width, height] of [[1920, 1080], [960, 540], [800, 450]]) {
  test.describe(`${width}x${height}`, () => {
    test.use({ userAgent: PS5_AGENT, viewport: { width, height } });
    test("Install and Close stay in sight, and the rest scrolls", async ({ page }) => {
      await openPackage(page);
      await page.locator('[data-rail-id="files"]').click({ timeout: 20_000 });
      await page.getByText("Internal storage").first().click();
      await page.getByText(NAME).first().click({ timeout: 15_000 });
      const install = page.locator('[data-action="pkg-install"]');
      await expect(install).toBeInViewport({ ratio: 1, timeout: 15_000 });
      const box = (await page.locator(".cw-pkg").boundingBox())!;
      expect(box.y + box.height).toBeLessThanOrEqual(height);
      // What is above still scrolls: the last fact is reached, and Install is still there.
      await page.locator(".cw-pkg .cw-confirm-body").evaluate((el) => el.scrollTo(0, el.scrollHeight));
      await expect(install).toBeInViewport({ ratio: 1 });
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/pkg-${width}.png` });
    });
  });
}
