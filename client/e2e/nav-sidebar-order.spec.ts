import { expect, test, type Page } from "@playwright/test";
import { routeEngine, seedConsole } from "./fixtures/engine";

// Hiding Play and Rooms, and the order of the pinned screens (#1431).

const HIDDEN = "ps5upload.desktop-sidebar.hidden.v1";
const PINNED = "ps5upload.desktop-sidebar.pinned.v1";

async function open(page: Page, saved: { hidden?: string[]; pinned?: string[] }, path = "/more") {
  await page.addInitScript(
    ([h, p, lists]) => {
      // Only the first load: a reload must find what the app saved.
      if (sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      if (lists.hidden) localStorage.setItem(h, JSON.stringify(lists.hidden));
      if (lists.pinned) localStorage.setItem(p, JSON.stringify(lists.pinned));
    },
    [HIDDEN, PINNED, saved] as const,
  );
  await seedConsole(page);
  await routeEngine(page, (p) => (p === "/api/version" ? { version: "14.0.21", caps: {} } : {}));
  await page.goto(path, { waitUntil: "domcontentloaded" });
  await expect(page.locator("main li > a").first()).toBeVisible({ timeout: 60_000 });
}

const links = (page: Page) =>
  page.getByTestId("sidebar-link").evaluateAll((all) => all.map((a) => a.getAttribute("href")));
const pins = (page: Page, group = "nav-pinned") =>
  page.locator(`[data-testid="${group}"] li > a`).evaluateAll((all) => all.map((a) => a.getAttribute("href")));

test.describe("the sidebar at 1280 px", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("saved choices are kept, and Bug Report and Thanks sit below Pinned", async ({ page }) => {
    await open(page, { hidden: ["/cheats"], pinned: ["/files", "/saves"] });
    expect((await links(page)).slice(0, 7)).toEqual(["/home", "/play", "/rooms", "/files", "/saves", "/bug-report", "/thanks"]);
    expect(await links(page)).not.toContain("/cheats");
  });

  test("a Play hidden before 10.0 is not lost with this version", async ({ page }) => {
    await open(page, { hidden: ["/cheats", "/play"] });
    expect(await links(page)).toContain("/play");
    expect(await links(page)).not.toContain("/cheats");
  });

  test("Play and Rooms hide, stay in More, and come back from there", async ({ page }) => {
    await open(page, {});
    const side = page.getByTestId("desktop-sidebar");
    for (const name of ["Play", "Rooms"]) {
      await side.getByRole("link", { name, exact: true }).hover();
      await side.getByRole("button", { name: `Hide ${name} from the sidebar` }).click();
    }
    expect(await links(page)).not.toContain("/play");
    await expect(side.getByText("2 hidden")).toBeVisible();
    await page.reload();
    await expect(page.locator('main a[href="/play"]')).toBeVisible({ timeout: 60_000 });
    expect(await links(page)).not.toContain("/rooms");
    await page.screenshot({ path: "../output/playwright/nav-hidden-1280.png" });
    await page.locator("main").getByRole("button", { name: "Show Play in the sidebar" }).click();
    expect((await links(page)).slice(0, 2)).toEqual(["/home", "/play"]);
  });

  test("pins move by dragging, and with the arrows by keyboard", async ({ page }) => {
    await open(page, { pinned: ["/files", "/saves", "/play"] });
    const group = page.getByTestId("nav-pinned");
    await group.locator('[data-pinned-row="/play"]').dragTo(group.locator('[data-pinned-row="/files"]'));
    await expect.poll(() => pins(page)).toEqual(["/play", "/files", "/saves"]);

    const before = (await group.locator('a[href="/files"]').boundingBox())!.height;
    await group.getByRole("button", { name: "Edit" }).focus();
    await page.keyboard.press("Enter");
    expect((await group.locator('a[href="/files"]').boundingBox())!.height).toBeCloseTo(before, 0);
    await page.screenshot({ path: "../output/playwright/nav-edit-1280.png" });
    await group.getByRole("button", { name: "Move Save Data up" }).focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => pins(page)).toEqual(["/play", "/saves", "/files"]);
    // The focus went with the row: the same key moves it on.
    await expect(group.getByRole("button", { name: "Move Save Data up" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect.poll(() => pins(page)).toEqual(["/saves", "/play", "/files"]);
    await expect(group.getByRole("button", { name: "Move Save Data down" })).toBeFocused();
    await group.getByRole("button", { name: "Done" }).click();
    await expect(group.getByRole("button", { name: /^Move/ })).toHaveCount(0);
    await page.reload();
    await expect.poll(() => pins(page), { timeout: 60_000 }).toEqual(["/saves", "/play", "/files"]);
  });
});

test.describe("a tablet, by touch", () => {
  test.use({ viewport: { width: 1100, height: 800 }, isMobile: true, hasTouch: true });

  test("the arrows are large enough for a finger", async ({ page }) => {
    await open(page, { pinned: ["/files", "/captures"] });
    const group = page.getByTestId("nav-pinned");
    await group.getByRole("button", { name: "Edit" }).tap();
    const down = group.getByRole("button", { name: "Move Files down" });
    const box = (await down.boundingBox())!;
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: "../output/playwright/nav-edit-touch.png" });
    await down.tap();
    await expect.poll(() => pins(page)).toEqual(["/captures", "/files"]);
  });
});

test.describe("More on a 320 px phone", () => {
  test.use({ viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true });

  test("Play and Rooms are listed, Pinned is above Bug Report, arrows reorder", async ({ page }) => {
    await open(page, { hidden: ["/play#hidden"], pinned: ["/files", "/captures"] });
    const main = page.locator("main");
    await expect(main.locator('a[href="/play"]')).toBeVisible();
    await expect(main.locator('a[href="/rooms"]')).toBeVisible();
    const pinned = (await page.getByTestId("more-pinned").boundingBox())!;
    const report = (await main.locator('a[href="/bug-report"]').boundingBox())!;
    expect(report.y).toBeGreaterThan(pinned.y + pinned.height - 1);
    await page.getByTestId("more-pinned").getByRole("button", { name: "Edit" }).tap();
    await page.getByRole("button", { name: "Move Files down" }).tap();
    await expect.poll(() => pins(page, "more-pinned")).toEqual(["/captures", "/files"]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    await page.screenshot({ path: "../output/playwright/nav-more-320.png" });
  });
});
