import { expect, test } from "@playwright/test";

// #246: editing an image was only offered once a game was picked, as "Look Inside", and the search
// answered "exfat" with just "Workshop".

const NAME = "View or edit an image";

test.beforeEach(async ({ page }) => {
  await page.route((u) => u.pathname.startsWith("/api/"), (r) =>
    r.fulfill({ status: 503, contentType: "application/json", body: '{"error":"down"}' }),
  );
});

test("the Workshop offers it before any game is picked", async ({ page }) => {
  await page.goto("/workshop", { waitUntil: "domcontentloaded" });
  await page.getByTestId("workshop-edit-image").click({ timeout: 30_000 });
  await expect(page).toHaveURL(/view=inside/);
  await expect(page.getByTestId("workshop-edit-image")).toHaveCount(0);
  await expect(page.getByRole("main").locator("#fpkg-source")).toBeVisible();
});

test("the search finds it by what people call it", async ({ page }) => {
  await page.goto("/workshop", { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("workshop-edit-image")).toBeVisible({ timeout: 30_000 });
  await page.keyboard.press("Control+k");
  const box = page.getByRole("dialog").getByRole("combobox").or(page.getByRole("dialog").getByRole("textbox")).first();
  for (const words of ["edit image", "exfat", "ffpfsc"]) {
    await box.fill(words);
    await expect(page.getByRole("dialog").getByText(NAME)).toBeVisible();
  }
  await page.getByRole("dialog").getByText(NAME).click();
  await expect(page).toHaveURL(/view=inside/);
});

for (const [lang, width] of [["en", 360], ["de", 360], ["ru", 390], ["ar", 360], ["en", 1280]] as const) {
  test(`the buttons stay on the screen (${lang}, ${width} px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.addInitScript((l) => window.localStorage.setItem("ps5upload.lang", l), lang);
    await page.goto("/workshop", { waitUntil: "domcontentloaded" });
    const button = page.getByTestId("workshop-edit-image");
    await expect(button).toBeVisible({ timeout: 30_000 });
    const box = (await button.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    // Not touching the button beside or below it.
    const next = (await button.locator("xpath=following-sibling::button[1]").boundingBox())!;
    const apart = Math.max(Math.abs(next.x - box.x) - (next.x > box.x ? box.width : next.width), next.y - box.y - box.height);
    expect(apart).toBeGreaterThanOrEqual(6);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/workshop-${lang}-${width}.png` });
  });
}
