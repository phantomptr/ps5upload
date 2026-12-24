import { expect, test } from "@playwright/test";
import { routeEngine, seedConsole } from "./fixtures/engine";

// The sidebar and More cut long names in German, Russian, Hungarian… to "Bildschirmfotos & Vi…".
// They go on in a second line now.
for (const lang of ["de", "ru", "hu", "fr", "ja"]) {
  test(`no menu name is cut in ${lang}`, async ({ page }) => {
    await page.addInitScript((l) => window.localStorage.setItem("ps5upload.lang", l), lang);
    await seedConsole(page);
    await routeEngine(page, (path) => (path === "/api/version" ? { version: "13.1.58", caps: {} } : {}));
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/more", { waitUntil: "domcontentloaded" });
    const links = page.getByTestId("sidebar-link");
    await expect(links.first()).toBeVisible({ timeout: 60_000 });
    await expect(page.locator("html")).toHaveAttribute("lang", lang);
    await expect(page.locator("main li > a").first()).toBeVisible({ timeout: 60_000 });
    const cut = await page
      .locator('[data-testid="sidebar-link"] > span:not([aria-label]), main li > a > span')
      .evaluateAll((all) =>
        all
          .filter((e) => e.clientWidth > 0 && (e.scrollWidth > e.clientWidth + 1 || e.scrollHeight > e.clientHeight + 3))
          .map((e) => e.textContent),
      );
    expect(cut).toEqual([]);
    // Pointing at a row shows its buttons beside the name: the row stays as tall as it was.
    const row = page.locator('[data-testid="sidebar-link"][href="/send"]');
    const before = (await row.boundingBox())!.height;
    await row.hover();
    expect((await row.boundingBox())!.height).toBeCloseTo(before, 0);
    await page.screenshot({ path: `../output/playwright/nav-${lang}.png` });
  });
}
