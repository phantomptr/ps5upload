import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";

// Home's tasks name the device each one comes from. The helper names a device it has no name for
// in English ("A device", "Another device"): the page says it in its own words, the same as the
// "In use by" badges. The helper's API stood in for; needs `npm run build:console` first.

const ORIGIN = "http://console.test";
const G = 1024 ** 3;

const BODIES: Record<string, unknown> = {
  "/api/token": { token: "test" },
  "/api/status": { version: "13.1.0", firmware: "13.60", model: "CFI-1215A", temp_c: 54, running: null, tz_min: 0 },
  "/api/volumes": { volumes: [] },
  "/api/jobs": {
    jobs: [
      // an upload from a paired device the helper knows by key only
      { job: "a".repeat(32), kind: "upload", state: "running", files_done: 1, files_total: 4, bytes_done: G, bytes_total: 4 * G, mine: false, name: "Astro", device: "A device" },
      // one from a named device
      { job: "b".repeat(32), kind: "upload", state: "running", files_done: 1, files_total: 4, bytes_done: G, bytes_total: 4 * G, mine: false, name: "Bloodborne", device: "Living room PC" },
    ],
    uploading: [],
    install_lock: { by_name: "Another device", label: "Installing Demo Game" },
  },
  "/api/fs/list": { entries: [], path: "/data", truncated: false },
};

test("Home names each task's device, and an unnamed one as Another device", async ({ page }) => {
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
    return route.fulfill({ contentType: "application/json", body: JSON.stringify(BODIES[url.pathname] ?? {}) });
  });
  await page.goto(`${ORIGIN}/`);
  await expect(page.locator(".cw-tag", { hasText: "Living room PC" })).toBeVisible({ timeout: 20_000 });
  // the upload from the unnamed device, and the install another device holds
  await expect(page.locator(".cw-tag", { hasText: /^Another device$/ })).toHaveCount(2);
  await expect(page.locator(".cw-tag", { hasText: /^A device$/ })).toHaveCount(0);
  expect(errors).toEqual([]);
});
