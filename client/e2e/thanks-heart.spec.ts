import { expect, test, type Page } from "@playwright/test";
import { routeEngine, seedConsole } from "./fixtures/engine";

// Thanks & Support has a filled red heart wherever it is listed, in every theme and size.

const SHOTS = "../output/playwright";

async function open(page: Page, theme: string, path: string, collapsed = false) {
  await page.addInitScript(
    ([t, c]) => {
      localStorage.setItem("ps5upload.theme", t);
      if (c) localStorage.setItem("ps5upload.desktop-sidebar.collapsed.v1", "1");
    },
    [theme, collapsed ? "1" : ""] as const,
  );
  await page.emulateMedia({ colorScheme: theme === "light" ? "light" : "dark", reducedMotion: "reduce" });
  await seedConsole(page);
  await routeEngine(page, (p) => (p === "/api/version" ? { version: "14.0.25", caps: {} } : {}));
  await page.goto(path, { waitUntil: "domcontentloaded" });
}

async function isRed(page: Page) {
  const heart = page.locator('a[href$="/thanks"] > .lucide-heart').filter({ visible: true }).first();
  await expect(heart).toBeVisible({ timeout: 60_000 });
  const look = await heart.evaluate((e) => {
    const s = getComputedStyle(e);
    const probe = document.createElement("i");
    probe.style.color = "var(--color-bad)";
    document.body.append(probe);
    const bad = getComputedStyle(probe).color;
    probe.remove();
    return { color: s.color, fill: s.fill, bad };
  });
  expect(look.color).toBe(look.bad);
  expect(look.fill).toBe(look.bad);
  return heart;
}

for (const theme of ["dark", "light"]) {
  for (const [name, width, height] of [["desktop", 1440, 900], ["narrow", 1024, 700]] as const) {
    test(`the sidebar at ${width} px, ${theme}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await open(page, theme, "/home");
      await isRed(page);
      await page.getByTestId("desktop-sidebar").screenshot({ path: `${SHOTS}/heart-${name}-${theme}.png` });
    });
  }

  test(`the sidebar with icons only, ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await open(page, theme, "/home", true);
    await isRed(page);
    await page.getByTestId("desktop-sidebar").screenshot({ path: `${SHOTS}/heart-icons-${theme}.png` });
  });

  test(`its own row stays red while it is open, ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await open(page, theme, "/thanks");
    await isRed(page);
    await page.screenshot({ path: `${SHOTS}/heart-open-${theme}.png` });
  });

  test(`More on a 360 px phone, ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await open(page, theme, "/more");
    await (await isRed(page)).scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${SHOTS}/heart-phone-${theme}.png` });
  });
}
