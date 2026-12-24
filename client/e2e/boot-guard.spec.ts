import { expect, test } from "@playwright/test";

// What an old WebView does with a part of the app it cannot run (#1332): main.tsx imports it, and it
// throws while it loads. The window must say so, where a person sees it.
test("an app that cannot start says so in the visible window", async ({ page }) => {
  await page.route("**/src/appMain.tsx*", (route) =>
    route.fulfill({ contentType: "text/javascript", body: 'new RegExp("(");' }),
  );
  await page.goto("/");
  // The built page links the app's stylesheet, which makes #root as high as the window; the dev
  // server brings it with the part that fails here.
  await page.addStyleTag({ url: "/src/index.css?direct" });
  await expect(page.locator("#root")).toHaveJSProperty("offsetHeight", page.viewportSize()!.height);
  const notice = page.getByRole("alert");
  await expect(notice).toContainText("PS5 Upload cannot start");
  await expect(notice).toContainText("Invalid regular expression");
  await expect(notice).toBeInViewport({ ratio: 1 });
  // On a phone, too.
  await page.setViewportSize({ width: 360, height: 560 });
  await expect(notice).toBeInViewport({ ratio: 1 });
});
