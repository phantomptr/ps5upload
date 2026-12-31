import { expect, test } from "@playwright/test";

// The network changed while the page was loading: the app's code was gone, and the page stayed on
// "cannot start in this web view" for good.
test("a page whose code could not be fetched loads itself once more", async ({ page }) => {
  await page.route(
    (url) => url.pathname.startsWith("/api/"),
    (route) => route.fulfill({ contentType: "application/json", body: "{}" }),
  );
  let asked = 0;
  await page.route(
    (url) => url.pathname.endsWith("/src/appMain.tsx"),
    (route) => (++asked === 1 ? route.abort("internetdisconnected") : route.continue()),
  );
  await page.goto("/thanks", { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("thanks")).toBeVisible({ timeout: 40_000 });
  expect(asked).toBe(2);
});
