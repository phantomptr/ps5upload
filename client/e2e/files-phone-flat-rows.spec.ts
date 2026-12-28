import { expect, test, type Page } from "@playwright/test";

import { routeEngine, seedConsole } from "./fixtures/engine";

// #936: on a phone the rows of Files took too much room. They are one flat list now, from edge to
// edge with a line between them: larger icons, the date changed at the end of the row, and a long
// name's lines close together. A wide window keeps a card for each row.

const LONG = "Dead.or.Alive.5.Last.Round.CUSA01778.v1.19.All.DLC.Backport.Fixed.pkg";
const DAY = 86_400;
const ENTRIES = [
  { name: "homebrew", kind: "dir", size: 0, mtime: 1_791_360_199 },
  { name: "sized", kind: "dir", size: 0, mtime: 1_791_360_199 - 9 * DAY },
  { name: LONG, kind: "file", size: 41e9, mtime: 1_791_360_199 - 20 * DAY },
  { name: "notes.txt", kind: "file", size: 2048, mtime: 1_791_360_199 - 40 * DAY },
  { name: "undated.txt", kind: "file", size: 10, mtime: 0 },
];

async function openFiles(page: Page, lang = "en") {
  await seedConsole(page);
  await page.addInitScript((l) => window.localStorage.setItem("ps5upload.lang", l), lang);
  await routeEngine(page, (path, req) => {
    if (path === "/api/version") return { version: "14.0.13", caps: {} };
    if (path === "/api/ps5/status")
      return { ok: true, version: "14.0.13", ucred_elevated: true, ps5_kernel: "releases/10.00", instance_id: 1, command_count: 1 };
    if (path === "/api/ps5/volumes")
      return { volumes: [{ path: "/data", fs_type: "ufs", total_bytes: 825e9, free_bytes: 410e9, writable: true }] };
    if (path === "/api/ps5/list-dir")
      return req.url().includes("homebrew")
        ? { entries: [{ name: "inside.txt", kind: "file", size: 1, mtime: 0 }], truncated: false }
        : { entries: ENTRIES, truncated: false };
    if (path === "/api/ps5/folder-sizes")
      return {
        dir: "/data",
        self: null,
        children: { sized: { bytes: 65e6, files: 3, measured_at_ms: 1_791_000_000_000, source: "measured", stored: false, partial: false } },
      };
    if (path === "/api/ps5/files/prefs") return { supported: true, favorites: [], recent: [], last: null };
    return undefined;
  });
  await page.goto("/files", { waitUntil: "domcontentloaded" });
  await expect(row(page, "notes.txt")).toBeVisible({ timeout: 60_000 });
}

const row = (page: Page, name: string) => page.getByRole("main").locator(`[data-fs-name="${name}"]`);

for (const [lang, viewport] of [
  ["en", { width: 390, height: 844 }],
  ["ar", { width: 390, height: 844 }],
  ["en", { width: 320, height: 640 }],
] as const) {
  test.describe(`phone ${viewport.width} ${lang}`, () => {
    test.use({ viewport, hasTouch: true, isMobile: true });

    test("flat rows from edge to edge, low, with the date at the end", async ({ page }) => {
      await openFiles(page, lang);
      const rtl = lang === "ar";
      const boxes = [];
      for (const e of ENTRIES) {
        const li = row(page, e.name);
        const box = (await li.boundingBox())!;
        boxes.push(box);
        expect(box.x, e.name).toBeLessThanOrEqual(0.5);
        expect(box.width, e.name).toBeGreaterThanOrEqual(viewport.width - 0.5);
        const look = await li.evaluate((el) => {
          const s = getComputedStyle(el);
          return { radius: s.borderTopLeftRadius, side: s.borderLeftWidth, line: s.borderBottomWidth, bg: s.backgroundColor };
        });
        expect(look).toEqual({ radius: "0px", side: "0px", line: "1px", bg: "rgba(0, 0, 0, 0)" });
        expect((await li.locator("svg").first().boundingBox())!.width).toBeGreaterThanOrEqual(28);
        const more = (await li.getByTestId("fs-row-more").boundingBox())!;
        expect(more.width).toBeGreaterThanOrEqual(44);
        expect(more.height).toBeGreaterThanOrEqual(44);
      }
      // One under the other, nothing between them; a one-line row was 72px and more.
      for (let i = 1; i < boxes.length; i++) expect(Math.abs(boxes[i].y - boxes[i - 1].y - boxes[i - 1].height)).toBeLessThan(1);
      expect(boxes[3].height).toBeGreaterThanOrEqual(48);
      expect(boxes[3].height).toBeLessThanOrEqual(56);

      // The date sits at the row's end, just before ⋮; no date, no word of one.
      for (const name of ["homebrew", "sized", LONG, "notes.txt"]) {
        const date = row(page, name).getByTestId("fs-row-date");
        await expect(date).toContainText(rtl ? /\d{4}/ : /Modified \w{3} \d+, 2026/);
        const d = (await date.boundingBox())!;
        const more = (await row(page, name).getByTestId("fs-row-more").boundingBox())!;
        const gap = rtl ? d.x - (more.x + more.width) : more.x - (d.x + d.width);
        expect(Math.abs(gap), name).toBeLessThanOrEqual(12);
      }
      await expect(row(page, "undated.txt").getByTestId("fs-row-date")).toHaveCount(0);
      // The folder's own date only, not also when its size was measured.
      await expect(row(page, "sized").getByTestId("fs-folder-size")).toHaveText("62.0 MiB");

      // A long name's lines are close together.
      const lines = await row(page, LONG)
        .locator("[data-fs-open]")
        .evaluate((el) => {
          const s = getComputedStyle(el);
          return { ratio: parseFloat(s.lineHeight) / parseFloat(s.fontSize), lines: el.getBoundingClientRect().height / parseFloat(s.lineHeight) };
        });
      expect(lines.ratio).toBeLessThanOrEqual(1.3);
      expect(lines.lines).toBeGreaterThanOrEqual(1.9);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

      // A tap on a folder's icon opens it as one on its name does; ⋮ stays its own.
      const box = boxes[0];
      await row(page, "homebrew").getByTestId("fs-row-more").tap();
      await expect(page.getByTestId("fs-row-menu")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("fs-row-menu")).toHaveCount(0);
      await page.touchscreen.tap(rtl ? box.x + box.width - 30 : box.x + 30, box.y + box.height / 2);
      await expect(row(page, "inside.txt")).toBeVisible();
    });
  });
}

test.describe("computer", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("keeps a card for each row, without the date", async ({ page }) => {
    await openFiles(page);
    const li = row(page, "notes.txt");
    const look = await li.evaluate((el) => {
      const s = getComputedStyle(el);
      return { round: parseFloat(s.borderTopLeftRadius) > 8, side: s.borderLeftWidth };
    });
    expect(look).toEqual({ round: true, side: "1px" });
    expect((await li.locator("svg").first().boundingBox())!.width).toBe(16);
    await expect(li.getByTestId("fs-row-date")).toHaveCount(0);
    await expect(row(page, "sized").getByTestId("fs-folder-size")).toContainText("2026");
  });
});
