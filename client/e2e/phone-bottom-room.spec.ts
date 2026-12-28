import { expect, test } from "@playwright/test";

// On a phone the tab bar floats over the bottom of the screen, so every screen keeps room under
// its content: scrolled to the end, nothing is left behind the bar. The tabbed screens (Payloads,
// Tasks, Help) were one screen tall and their content ran past that, past the room too.
// Long: taller than the screen once loaded (their content arrives after the heading).
const LONG = ["/faq", "/faq?tab=whats-new", "/more", "/settings"];
for (const path of [...LONG, "/payloads", "/activity"]) {
  test(`phone: ${path} scrolls clear of the tab bar`, async ({ page }) => {
    await page.setViewportSize({ width: 412, height: 900 });
    await page.goto(path, { waitUntil: "domcontentloaded" });
    const root = page.locator("[data-scroll-root]:visible");
    await expect(root).toHaveCount(1, { timeout: 30_000 });
    await page.getByRole("main").getByRole("heading").first().waitFor();
    const gap = () =>
      root.evaluate((el, long) => {
        if (long && el.scrollHeight <= el.clientHeight) return -1; // not loaded yet
        el.scrollTop = el.scrollHeight;
        const nav = document.querySelector("[data-bottom-nav]")!.getBoundingClientRect();
        let bottom = 0;
        for (const e of Array.from(el.querySelectorAll("*"))) {
          const b = e.getBoundingClientRect();
          if (b.width > 0 && b.height > 0) bottom = Math.max(bottom, b.bottom);
        }
        return nav.top - bottom;
      }, LONG.includes(path));
    await expect.poll(gap, { timeout: 10_000 }).toBeGreaterThanOrEqual(0);
  });
}

// A log viewer still fills the screen and scrolls inside itself.
test("phone: a log viewer keeps the screen's height", async ({ page }) => {
  await page.setViewportSize({ width: 412, height: 900 });
  await page.goto("/activity?tab=logs", { waitUntil: "domcontentloaded" });
  const root = page.locator("[data-scroll-root]:visible");
  await expect(root).toHaveCount(1, { timeout: 30_000 });
  await expect
    .poll(() => root.evaluate((el) => el.querySelector(".app-page")?.className ?? ""))
    .toContain("h-full");
});

// #936: the bar is lower than it was (72px, 11px from the edge), each tab still as tall as a finger
// needs, and it stays over the room Android keeps for its own buttons.
test("phone: the tab bar is low, with finger-sized tabs, over the system's buttons", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/more", { waitUntil: "domcontentloaded" });
  const nav = page.locator("[data-bottom-nav]");
  await expect(nav).toBeVisible({ timeout: 30_000 });
  const check = async (inset: number) => {
    const box = (await nav.boundingBox())!;
    expect(box.height).toBeLessThanOrEqual(60);
    const under = 844 - inset - (box.y + box.height);
    expect(under).toBeGreaterThanOrEqual(4);
    expect(under).toBeLessThanOrEqual(8);
    const tabs = await nav.locator("a").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height));
    expect(tabs).toHaveLength(6);
    for (const h of tabs) expect(h).toBeGreaterThanOrEqual(44);
  };
  await check(0);
  await page.evaluate(() => document.documentElement.style.setProperty("--nav-inset-bottom", "48px"));
  await check(48);
  // At a small text size too.
  await page.evaluate(() => {
    document.documentElement.style.setProperty("--nav-inset-bottom", "0px");
    document.documentElement.style.setProperty("font-size", "14px", "important");
  });
  await check(0);
});
