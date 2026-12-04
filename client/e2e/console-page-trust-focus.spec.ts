import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";

// Files › Network servers › Add on the helper's own page, with the controller: Save on a server
// whose certificate is not trusted yet turns into the trust question, and the focus goes with it
// (the focused Save button is gone; the focus fell out of the dialog). The helper's API stood in
// for; needs `npm run build:console` first.

const PS5_AGENT =
  "Mozilla/5.0 (PlayStation; PlayStation 5/13.60) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.4 Safari/605.1.15";
const ORIGIN = "http://console.test";
const G = 1024 ** 3;

test.use({ userAgent: PS5_AGENT, viewport: { width: 1920, height: 1080 } });

test("the trust question takes the focus from Save", async ({ page }) => {
  const errors: string[] = [];
  let saves = 0;
  await page.addInitScript(() => localStorage.setItem("ps5upload.console.tourSeen", "1"));
  page.on("pageerror", (e) => errors.push(e.message));
  const html = readFileSync(resolve(process.cwd(), "dist-console/index.html"), "utf8");
  await page.route(`${ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (!url.pathname.startsWith("/api/")) {
      if (url.pathname === "/" || url.pathname.endsWith(".html")) return route.fulfill({ contentType: "text/html", body: html });
      return route.fulfill({ status: 404, body: "" });
    }
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    switch (url.pathname) {
      case "/api/token":
        return json({ token: "test" });
      case "/api/volumes":
        return json({ volumes: [{ path: "/data", mount_from: "/dev/ssd0.user", total_bytes: 800 * G, free_bytes: 163 * G, writable: true }] });
      case "/api/smb/shares":
        return json({ shares: [], max: 16, protocols: ["smb", "ftp", "ftps", "webdav", "webdavs", "sftp"] });
      case "/api/smb/save":
        saves++;
        return json({ error: "host_key_unknown", fingerprint: "SHA256:q1w2e3r4", subject: "nas.local", issuer: "nas.local", not_after: 1798000000 }, 409);
      default:
        return json({});
    }
  });
  await page.goto(`${ORIGIN}/`);
  await page.locator('[data-rail-id="files"]').click({ timeout: 20_000 });
  await page.locator('[data-action="smb-add"]').click();
  await page.locator('[data-field="server"]').fill("ftps://nas.local/games");
  await page.locator('[data-action="smb-save"]').focus();
  await page.keyboard.press("Enter");
  await expect(page.locator('[data-action="trust-key"]')).toBeVisible();
  expect(saves).toBe(1);
  await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-action") ?? "")).toBe("trust-key");
  expect(errors).toEqual([]);
});
