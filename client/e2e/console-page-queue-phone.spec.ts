import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";

// #1017: on a phone, Home's queue rows gave the buttons their width first. The name stood in a
// column one word wide, and with two buttons the row ran off the screen. A real browser, the
// helper's API stood in for. Needs `npm run build:console` first.

const ORIGIN = "http://console.test";
const G = 1024 ** 3;
const LONG = "A Rather Long Game Name With Every Skin Pack And The Season Pass Unlocker";

const queued = (id: number, over: object = {}) => ({
  id, kind: "install", state: "pending", step: 0, via: "", replace: false, src: `/mnt/usb0/${id}.pkg`, dest: "", name: LONG, key: `k${id}`,
  job: "", error: "", wait: "", elapsed_s: 0, bytes_done: 0, bytes_total: 0, cancel: false, ...over,
});

const BODIES: Record<string, unknown> = {
  "/api/token": { token: "test" },
  "/api/status": { version: "14.0.18", firmware: "13.60", model: "CFI-1215A", temp_c: 54, running: null, tz_min: 0 },
  "/api/volumes": { volumes: [] },
  "/api/jobs": {
    jobs: [
      { job: "a".repeat(32), kind: "op", state: "running", files_done: 0, files_total: 0, bytes_done: 40 * G, bytes_total: 90 * G, mine: true, name: LONG, elapsed_s: 416 },
    ],
    uploading: [],
  },
  "/api/queue": {
    paused: false,
    reason: "",
    items: [
      queued(1, { state: "running", kind: "copy", job: "b".repeat(32), bytes_done: 4 * G, bytes_total: 9 * G }),
      queued(2),
      queued(3),
      // No space to break at.
      queued(4, { name: "UP0000-PPSA00000_00-ALONGPACKAGENAME0-A0100-V0100-WITHOUT_ANY_SPACE_IN_IT.pkg" }),
    ],
  },
};

async function open(page: Page) {
  await page.addInitScript(() => localStorage.setItem("ps5upload.console.tourSeen", "1"));
  const html = readFileSync(resolve(process.cwd(), "dist-console/index.html"), "utf8");
  await page.route(`${ORIGIN}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/") return route.fulfill({ contentType: "text/html", body: html });
    if (!path.startsWith("/api/")) return route.fulfill({ status: 404, body: "" });
    // No news feed: the page reads its lists itself.
    if (path === "/api/events") return route.fulfill({ status: 404, contentType: "application/json", body: '{"error":"not_found"}' });
    return route.fulfill({ contentType: "application/json", body: JSON.stringify(BODIES[path] ?? {}) });
  });
  await page.goto(`${ORIGIN}/`);
  await expect(page.locator('[data-queue-item="4"]')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator(".cw-task")).toHaveCount(5);
}

/** Every row of Tasks and Queue: where its text and its buttons are. */
const measure = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll(".cw-task")].map((row) => {
      const box = (e: Element) => {
        const r = e.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width };
      };
      const text = row.querySelector(".cw-task-text")!;
      return { row: box(row), text: box(text), textRuns: text.scrollWidth - text.clientWidth, buttons: [...row.querySelectorAll("button")].map(box) };
    }),
  );

for (const width of [360, 390, 412]) {
  test(`${width} px: a row's text has the whole width, its buttons are below it and inside the card`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await open(page);
    const rows = await measure(page);
    expect(rows.map((r) => r.buttons.length)).toEqual([1, 1, 1, 2, 2]);
    for (const r of rows) {
      expect(r.row.right).toBeLessThanOrEqual(width);
      expect(r.text.width).toBeGreaterThan(r.row.width * 0.7);
      expect(r.textRuns).toBeLessThanOrEqual(0);
      for (const b of r.buttons) {
        expect(b.top).toBeGreaterThanOrEqual(r.text.bottom);
        expect(b.left).toBeGreaterThanOrEqual(r.row.left);
        expect(b.right).toBeLessThanOrEqual(r.row.right);
        expect(b.bottom).toBeLessThanOrEqual(r.row.bottom);
      }
    }
  });
}

test("on a wide screen the buttons stay beside the text", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await open(page);
  for (const r of await measure(page))
    for (const b of r.buttons) {
      expect(b.left).toBeGreaterThanOrEqual(r.text.right);
      expect(b.top).toBeLessThan(r.text.bottom);
      expect(b.right).toBeLessThanOrEqual(r.row.right);
    }
});
