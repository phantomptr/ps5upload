import { expect, test } from "@playwright/test";

// A PlayStation Portal's system WebView crashes the app as it opens a drop-down's own list (#1358):
// there the app shows a list of its own, and everywhere else the native one stays.

const agent = (device: string) =>
  `Mozilla/5.0 (Linux; Android 13; ${device}; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/109.0.5414.123 Safari/537.36`;

for (const [name, device, own] of [
  ["a PlayStation Portal", "Bengal for arm64 Build/7.3.0-20261002.r1-rel", true],
  ["another Android device", "Pixel Tablet Build/TQ3A.230805.001", false],
] as const) {
  test.describe(name, () => {
    test.use({ userAgent: agent(device), viewport: { width: 960, height: 540 }, hasTouch: true });

    test(own ? "gets the app's own list" : "keeps the native list", async ({ page }) => {
      await page.route(
        (u) => u.pathname.startsWith("/api/"),
        (route) => route.fulfill({ status: 200, contentType: "application/json", body: "{}" }),
      );
      await page.goto("/bug-report", { waitUntil: "domcontentloaded" });
      const often = page.getByRole("main").getByLabel("How often?");
      await expect(often).toBeVisible({ timeout: 60_000 });
      await often.scrollIntoViewIfNeeded();
      const before = await often.inputValue();
      const kept = await often.evaluate((el) =>
        el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true })),
      );
      const list = page.getByRole("dialog").getByRole("listbox");
      // Prevented: the WebView's own list never opens.
      expect(kept).toBe(!own);
      if (!own) return expect(list).toHaveCount(0);

      await expect(list).toBeVisible();
      await expect(list.getByRole("option", { selected: true })).toHaveCount(1);
      await list.getByRole("option", { selected: false }).last().click();
      await expect(list).toHaveCount(0);
      expect(await often.inputValue()).not.toBe(before);

      // A real tap and the buttons open it too; Escape leaves the choice as it was.
      const picked = await often.inputValue();
      await often.tap();
      await expect(list).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(list).toHaveCount(0);
      await often.press("Enter");
      await expect(list).toBeVisible();
      await page.keyboard.press("Escape");
      expect(await often.inputValue()).toBe(picked);

      // A list inside its label is not titled with its own choices, and one opened while something
      // is in full screen shows there.
      await page.evaluate(() => {
        const box = document.createElement("div");
        box.id = "full";
        box.innerHTML =
          "<button>Fill</button><label><span>Quality</span><select><option>High</option><option>Low</option></select></label>";
        box.querySelector("button")!.onclick = () => void box.requestFullscreen();
        document.querySelector("main")!.prepend(box);
      });
      await page.getByRole("button", { name: "Fill" }).click();
      await expect.poll(() => page.evaluate(() => document.fullscreenElement?.id)).toBe("full");
      await page.locator("#full select").press("Enter");
      const full = page.locator("#full").getByRole("dialog");
      await expect(full.getByRole("heading")).toHaveText("Quality");
      await full.getByRole("option", { name: "Low" }).click();
      await expect(page.locator("#full select")).toHaveValue("Low");
    });
  });
}
