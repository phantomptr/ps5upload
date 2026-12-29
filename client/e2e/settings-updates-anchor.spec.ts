import { expect, test } from "@playwright/test";

// `/settings#updates`: "Check for updates" and "Update from" in the search end there, also when the
// page is open already, further down.
test("the Updates section comes into view, and again from further down", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("ps5upload.onboarding.done", "1"));
  await page.goto("/settings#updates");
  const title = page.getByRole("heading", { name: "Updates", exact: true }).first();
  await expect(title).toBeInViewport({ timeout: 15_000 });
  await page.getByRole("heading", { name: "Automation", exact: true }).scrollIntoViewIfNeeded();
  await expect(title).not.toBeInViewport();
  await page.evaluate(() => {
    // What the router writes for a click on a link: another key, the same address.
    const state = { key: "again", idx: 1, usr: null };
    history.pushState(state, "", "/settings#updates");
    dispatchEvent(new PopStateEvent("popstate", { state }));
  });
  await expect(title).toBeInViewport({ timeout: 10_000 });
});
