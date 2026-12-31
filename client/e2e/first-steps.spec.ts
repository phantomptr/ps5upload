import { expect, test } from "@playwright/test";
import { routeEngine } from "./fixtures/engine";

// With no PS5 in the app yet, Home and Add a PS5 lead to the FAQ's first steps (#1238).
for (const [width, height] of [[1280, 900], [320, 640]]) {
  test.describe(`at ${width} px`, () => {
    test.use({ viewport: { width, height } });

    for (const from of ["/home", "/connection"]) {
      test(`${from} links to the first steps`, async ({ page }) => {
        await routeEngine(page, (p) => (p === "/api/version" ? { version: "14.0.21", caps: {} } : {}));
        await page.goto(from, { waitUntil: "domcontentloaded" });
        const link = page.getByTestId("first-steps-link").filter({ visible: true });
        await expect(link).toHaveText("New here? Read the first steps", { timeout: 60_000 });
        await link.scrollIntoViewIfNeeded();
        await page.screenshot({ path: `../output/playwright/first-steps${from.replace("/", "-")}-${width}.png` });
        await link.click();
        await expect(page).toHaveURL(/\/faq\?item=/);
        // The answer itself is open, and nothing (the Add a PS5 sheet) lies over it.
        const step = page.getByText("Turn on save backups:", { exact: false });
        await expect(step).toBeVisible({ timeout: 30_000 });
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await step.click({ trial: true });
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        await page.screenshot({ path: `../output/playwright/first-steps-faq${from.replace("/", "-")}-${width}.png` });
      });
    }
  });
}
