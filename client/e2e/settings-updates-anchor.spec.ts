import { expect, test } from "@playwright/test";

// In the app the search leads to Settings > Updates, from anywhere, also from further down that page.
test("Update from, in the search, brings the Updates section into view each time", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("ps5upload.onboarding.done", "1");
    const w = window as unknown as Record<string, unknown>;
    w.isTauri = true;
    w.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
      transformCallback: () => 0,
      convertFileSrc: (path: string) => path,
    };
    w.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
    Object.assign(w.__TAURI_INTERNALS__ as object, {
      invoke: async (cmd: string) => {
        if (cmd === "update_mirrors") return ["sourceforge"];
        if (cmd === "app_version" || cmd === "plugin:app|version") return "1.0.0";
        return null;
      },
    });
  });
  const choice = page.getByTestId("update-from");
  const viaSearch = async (words: string) => {
    await page.keyboard.press("Control+k");
    // Typed sooner, the letters go nowhere.
    await expect(page.getByRole("dialog").getByRole("textbox")).toBeFocused();
    await page.keyboard.type(words);
    await page.getByRole("dialog").getByText("Update from", { exact: true }).click({ timeout: 10_000 });
  };
  await page.goto("/settings");
  await expect(choice).toBeAttached({ timeout: 15_000 });
  await viaSearch("sourceforge");
  await expect(choice).toBeInViewport({ timeout: 10_000 });
  await page.getByRole("heading", { name: "Automation", exact: true }).scrollIntoViewIfNeeded();
  await expect(choice).not.toBeInViewport();
  await viaSearch("镜像");
  await expect(choice).toBeInViewport({ timeout: 10_000 });

  // A card further up that gets its content only now doesn't push it out of sight.
  await page.getByRole("heading", { name: "Automation", exact: true }).scrollIntoViewIfNeeded();
  await viaSearch("sourceforge");
  await expect(choice).toBeInViewport({ timeout: 10_000 });
  await page.getByTestId("settings-app").evaluate((el) => {
    (el.firstElementChild as HTMLElement).style.paddingBottom = "3000px";
  });
  await page.waitForTimeout(500);
  await expect(choice).toBeInViewport();
});
