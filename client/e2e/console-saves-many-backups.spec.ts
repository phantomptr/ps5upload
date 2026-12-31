import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";

// Saves on the helper's own page with 154 backups of one game (#1396), the helper's API stood in for.
// Needs `npm run build:console` first. On a phone each backup was a card of 256 px and more, and
// Close came after the last one.

const ORIGIN = "http://console.test";
const G = 1024 ** 3;
const U = "1a2b3c4d";
const dir = (name: string) => ({ name, kind: "dir", size: 0, mtime: 0 });
const two = (n: number) => String(n).padStart(2, "0");
const MANY = Array.from({ length: 154 }, (_, i) => dir(`2026-12-${two(27 - Math.floor(i / 8))}_${two(20 - (i % 8))}-40-28Z${i === 2 ? "_auto" : ""}`));
const NAMES: Record<string, string> = { CUSA01760: "DARK SOULS II: Scholar of the First Sin", CUSA08495: "Astro", CUSA16163: "Moss" };

async function openSaves(page: Page, running: string | null = null) {
  await page.addInitScript(() => localStorage.setItem("ps5upload.console.tourSeen", "1"));
  const html = readFileSync(resolve(process.cwd(), "dist-console/index.html"), "utf8");
  await page.route(`${ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (!url.pathname.startsWith("/api/")) {
      if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: html });
      return route.fulfill({ status: 404, body: "" });
    }
    const json = (body: unknown) => route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
    const path = ((route.request().postDataJSON() ?? {}) as { path?: string }).path ?? "";
    const vol = (at: string, from: string) => ({ path: at, mount_from: from, total_bytes: 800 * G, free_bytes: 163 * G, writable: true });
    switch (url.pathname) {
      case "/api/token":
        return json({ token: "test" });
      case "/api/status":
        return json({ version: "14.0.15", firmware: "12.40", model: "CFI-1215A", running: running && { title_id: running, app_id: 1 }, tz_min: 0 });
      case "/api/volumes":
        return json({ volumes: [vol("/data", "/dev/ssd0.user"), vol("/mnt/usb0", "/dev/da0s1")] });
      case "/api/users":
        return json({ users: [{ id: 0x1a2b3c4d, name: "Alex", foreground: true }] });
      case "/api/apps/db":
        return json({ apps: Object.entries(NAMES).map(([title_id, name]) => ({ title_id, name })), more: false });
      case "/api/fs/list": {
        let entries: object[] = [];
        if (path === "/user/home") entries = [dir(U)];
        else if (path === `/user/home/${U}/savedata`) entries = Object.keys(NAMES).map(dir);
        else if (path.endsWith(`/save-backups/${U}/CUSA01760`)) entries = MANY;
        else if (path.endsWith(`/save-backups/${U}/CUSA16163`)) entries = [dir("2026-10-01_10-00-00Z")];
        else if (path.includes("CUSA01760")) entries = [{ name: "sdimg_x", kind: "file", size: 18.9 * 1024 ** 2, mtime: 0 }];
        return json({ entries, more: false });
      }
      default:
        return json({});
    }
  });
  await page.goto(`${ORIGIN}/`);
  await page.locator('[data-rail-id="saves"]').click({ timeout: 20_000 });
}

const cards = (page: Page) => page.locator("[data-save-key]").evaluateAll((els) => els.map((e) => e.getAttribute("data-save-key")!.split("/")[1]));
const focusOn = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute("data-action") ?? "");

test.describe("on a phone", () => {
  test.use({ viewport: { width: 360, height: 667 }, isMobile: true, hasTouch: true });

  test("five backups and more show at once, Close stays on the screen, and the drive is named", async ({ page }) => {
    await openSaves(page);
    await page.locator('[data-place="/mnt/usb0/ps5upload/save-backups"]').click();
    await page.locator('[data-save-key$="CUSA01760"]').click();
    const sheet = page.locator(".cw-saves-sheet");
    await expect(sheet.locator("[data-backup]")).toHaveCount(154);
    await expect(sheet.locator("[data-shown-place]")).toContainText("usb0");
    const whole = () =>
      sheet.evaluate((el) => {
        const box = el.querySelector(".cw-saves-body")!.getBoundingClientRect();
        return Array.from(el.querySelectorAll("[data-backup]")).filter((r) => r.getBoundingClientRect().top >= box.top && r.getBoundingClientRect().bottom <= box.bottom).length;
      });
    await expect.poll(whole).toBeGreaterThanOrEqual(5);
    await sheet.locator("[data-backup]").last().scrollIntoViewIfNeeded();
    const close = sheet.locator('[data-action="save-sheet-close"]');
    await expect(close).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
    await close.click();
    await expect(sheet).toHaveCount(0);
  });

  test("the last backed up game is first, a pinned one before it, also after a reload", async ({ page }) => {
    await openSaves(page);
    await expect.poll(() => cards(page)).toEqual(["CUSA01760", "CUSA16163", "CUSA08495"]);
    await page.locator('[data-save-key$="CUSA08495"]').click();
    await page.locator('[data-action="save-pin"]').click();
    await page.locator('[data-action="save-sheet-close"]').click();
    await expect.poll(() => cards(page)).toEqual(["CUSA08495", "CUSA01760", "CUSA16163"]);
    await page.reload();
    await page.locator('[data-rail-id="saves"]').click();
    await expect.poll(() => cards(page)).toEqual(["CUSA08495", "CUSA01760", "CUSA16163"]);
    await page.locator('[data-action="saves-sort"]').click();
    await expect.poll(() => cards(page)).toEqual(["CUSA08495", "CUSA01760", "CUSA16163"]); // A to Z: Astro, DARK SOULS II, Moss
  });
});

test.describe("on the TV", () => {
  test.use({ viewport: { width: 1920, height: 1080 } });

  test("Back up now asks first while the game runs (#1448)", async ({ page }) => {
    await openSaves(page, "CUSA08495");
    const copies: string[] = [];
    page.on("request", (r) => void (r.url().includes("/api/fs/copy") && copies.push(r.url())));
    await page.locator('[data-save-key$="CUSA08495"]').click();
    await page.locator('[data-action="save-backup"]').click();
    await expect(page.getByText("Astro is running and may be saving right now.")).toBeVisible();
    expect(copies).toEqual([]);
    await page.getByRole("button", { name: "Back up now anyway" }).click();
    await expect.poll(() => copies.length).toBeGreaterThan(0);
  });

  test("the controller starts on Back up now, reaches Close above it, and never lands on Delete from there", async ({ page }) => {
    await openSaves(page);
    await page.locator('[data-save-key$="CUSA01760"]').click();
    await expect(page.locator("[data-backup]")).toHaveCount(154);
    expect(await focusOn(page)).toBe("save-backup");
    const press = async (key: string) => {
      await page.keyboard.press(key);
      return focusOn(page);
    };
    expect(await press("ArrowUp")).toBe("save-sheet-close");
    expect(await press("ArrowDown")).toBe("save-pin");
    expect(await press("ArrowLeft")).toBe("save-backup");
    // Far down the list Close is still on the screen, and the way back up ends there.
    for (let i = 0; i < 20; i++) await press("ArrowDown");
    await expect(page.locator('[data-action="save-sheet-close"]')).toBeInViewport({ ratio: 1 });
    for (let i = 0; i < 25; i++) await press("ArrowUp");
    expect(await focusOn(page)).toBe("save-sheet-close");
    await page.keyboard.press("Enter");
    await expect(page.locator(".cw-saves-sheet")).toHaveCount(0);
    expect(await page.evaluate(() => document.activeElement?.getAttribute("data-save-key"))).toBe(`${U}/CUSA01760`);
  });
});
