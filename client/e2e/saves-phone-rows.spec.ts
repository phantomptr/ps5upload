import { expect, test, type Page } from "@playwright/test";

import { routeEngine, seedConsole } from "./fixtures/engine";

// Save Data on a phone (#1396): a save took 222 px, so under three fit on the screen, and the longer
// button of Restore…'s list ran past the window's edge. A row's ⋯ menu was cut off at the list's
// edge: with one save only its first line showed, on a computer too.

const U = 0x10000000;
const NAMES: Record<string, string> = {
  PPSA01650: "Astro Bot",
  PPSA38500: "A Very Long Game Name That Goes On And On: Definitive Director's Cut Edition",
  CUSA01760: "DARK SOULS II: Scholar of the First Sin",
};
const IDS = Object.keys(NAMES);

async function openSaves(page: Page, lang: string, ids = IDS) {
  await seedConsole(page);
  await page.addInitScript((l) => window.localStorage.setItem("ps5upload.lang", l), lang);
  await routeEngine(page, (path) => {
    if (path === "/api/version") return { version: "14.0.14", caps: {} };
    if (path === "/api/ps5/status")
      return { ok: true, version: "14.0.14", ucred_elevated: true, ps5_kernel: "releases/10.00", instance_id: 1, command_count: 1 };
    if (path === "/api/profile/info")
      return {
        ok: true,
        uid: U,
        uid_hex: "10000000",
        username: "Ann",
        users: [
          { uid: U, uid_hex: "10000000", username: "Ann" },
          { uid: 2 * U, uid_hex: "20000000", username: "Ben" },
        ],
        slots: [],
      };
    if (path === "/api/ps5/apps/installed") return { titles: ids.map((id) => ({ title_id: id, title_name: NAMES[id] })), incomplete: false };
    if (path === "/api/ps5/saves/list")
      return {
        saves: ids.map((id, i) => ({
          title_id: id,
          user_id: U,
          path: `/user/home/10000000/${id[0] === "P" ? "savedata_prospero" : "savedata"}/${id}`,
          size: 1_572_864,
          mtime: 1_761_800_000 - i,
          kind: id[0] === "P" ? "ps5" : "ps4",
        })),
      };
    if (path === "/api/save-backup")
      return { settings: { enabled: true, dir: "/backups", keep: 5, hosts: [] }, status: { running: false, last_at: 0, backed_up: 0, failed: 0, last_error: null } };
    if (path === "/api/save-backup/server")
      return {
        settings: { mode: "off", target: "", every_hours: 24, keep: 5, hosts: [], users: [] },
        status: { running: false, last_at: 0, last_trigger: "", backed_up: 0, verified: 0, failed: 0, last_error: null, last_verified: null, last_check_at: 0 },
        next_at: null,
      };
    if (path === "/api/save-backup/list")
      return { backups: [1, 2, 3].map((d) => ({ file: `b${d}.zip`, title_id: "PPSA01650", user_id: U, stamp: `2026-11-0${d}_120000`, size: 2e6 })) };
    return undefined;
  });
  await page.goto("/saves", { waitUntil: "domcontentloaded" });
  await expect(page.locator('[data-testid="save-row"]:visible')).toHaveCount(ids.length, { timeout: 60_000 });
}

for (const [lang, width] of [
  ["en", 360],
  ["de", 360],
  ["ru", 360],
  ["ar", 390],
] as const) {
  test.describe(`phone ${width} ${lang}`, () => {
    test.use({ viewport: { width, height: 800 }, isMobile: true, hasTouch: true });

    test("a save is a low row, and Restore's buttons stay in their window", async ({ page }) => {
      await openSaves(page, lang);
      const rows = page.locator('[data-testid="save-row"]:visible');
      for (const row of await rows.all()) {
        const box = (await row.boundingBox())!;
        // Russian's two labels just fit on one line, or just not: it depends on the font.
        expect(box.height).toBeLessThanOrEqual(lang === "ru" ? 210 : 165);
        if (lang === "ru") continue;
        const backUp = (await row.getByTestId("save-back-up-now").boundingBox())!;
        const restore = (await row.getByTestId("save-restore-pick").boundingBox())!;
        expect(Math.abs(backUp.y - restore.y)).toBeLessThan(2); // one line
      }
      await expect(rows.first()).toContainText("PPSA01650");
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);

      await rows.first().getByTestId("save-restore-pick").click();
      const dialog = page.getByTestId("save-restore-dialog");
      const other = dialog.getByTestId("save-backup-restore-to-user").first();
      await expect(other).toBeVisible();
      const d = (await dialog.boundingBox())!;
      const b = (await other.boundingBox())!;
      expect(b.x).toBeGreaterThanOrEqual(d.x);
      expect(b.x + b.width).toBeLessThanOrEqual(d.x + d.width);
    });
  });
}

test("a lone save's ⋯ menu shows whole, not cut off at the list's edge", async ({ page }) => {
  await openSaves(page, "en", ["PPSA01650"]);
  await page.getByRole("button", { name: "More for this save" }).click();
  // The last item is what a finger or the mouse would hit there, not something over it.
  const last = page.getByRole("menuitem").last();
  await expect(last).toBeVisible();
  expect(
    await last.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return !!hit && el.contains(hit);
    }),
  ).toBe(true);
});
