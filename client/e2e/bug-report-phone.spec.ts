import { expect, test, type Route } from "@playwright/test";

// #1036: on a phone, Create report looked dead. It stayed grey until "What went wrong?" had a few
// words, nothing marked that field, and pressing a disabled button does nothing at all. Now the
// button always answers: with the description missing it brings that field into view (clear of
// the action bar and the tab bar) and says what it needs; filled in, it makes the zip.

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

test("phone: Create report takes you to the missing field, then makes the zip", async ({ page }) => {
  await page.setViewportSize({ width: 412, height: 892 });
  let bundled = false;
  await page.route(
    (u) => u.pathname.startsWith("/api/"),
    async (route) => {
      const req = route.request();
      const p = new URL(req.url()).pathname;
      if (p === "/api/version") return json(route, { caps: {}, version: "13.0.16" });
      if (p === "/api/event-journal") return json(route, { dropped: 0, events: [] });
      if (p === "/api/bug-report/bundle" && req.method() === "POST") {
        bundled = true;
        return route.fulfill({ status: 200, contentType: "application/zip", body: "PK\u0005\u0006" + "\0".repeat(18) });
      }
      if (p === "/api/jobs") return json(route, []);
      return json(route, {});
    },
  );

  await page.goto("/bug-report", { waitUntil: "domcontentloaded" });
  const main = page.getByRole("main");
  const create = main.getByRole("button", { name: "Create report" });
  await expect(create).toBeVisible({ timeout: 30_000 });
  await expect(create).toBeEnabled();
  await expect(main.getByText("Required")).toBeVisible();

  // Pressed with nothing written: the description field comes into view, focused, and says why.
  await create.click();
  const what = main.getByLabel("What went wrong?");
  await expect(what).toBeFocused();
  await expect(what).toHaveAttribute("aria-invalid", "true");
  await expect(main.getByText(/at least 8 letters/)).toBeVisible();
  await expect(what).toBeInViewport();
  // Nothing floats over it: a tap in its middle lands on the field itself.
  await expect
    .poll(() =>
      what.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === el;
      }),
    )
    .toBe(true);

  // The line in the bar is a way there too.
  await what.blur();
  await main.getByTestId("br-blocked").click();
  await expect(what).toBeFocused();

  await what.fill("The app froze on the Volumes screen.");
  await expect(main.getByTestId("br-blocked")).toHaveCount(0);
  await expect(what).not.toHaveAttribute("aria-invalid", "true");
  await create.click();
  await expect(main.getByTestId("br-saved")).toBeVisible({ timeout: 30_000 });
  expect(bundled).toBe(true);

  // Start over empties the form.
  await main.getByRole("button", { name: "Start over" }).click();
  await expect(main.getByTestId("br-saved")).toHaveCount(0);
  await expect(what).toHaveValue("");
});

test("phone: Activity & logs links to the bug report zip", async ({ page }) => {
  await page.setViewportSize({ width: 412, height: 892 });
  await page.route(
    (u) => u.pathname.startsWith("/api/"),
    (route) => json(route, new URL(route.request().url()).pathname === "/api/jobs" ? [] : {}),
  );
  await page.goto("/tasks?tab=logs", { waitUntil: "domcontentloaded" });
  const link = page.getByRole("main").getByTestId("activity-bug-zip");
  await expect(link).toBeVisible({ timeout: 30_000 });
  await expect(link).toHaveText("Make a bug report zip");
  await link.click();
  await expect(page).toHaveURL(/\/bug-report$/);
  await expect(page.getByRole("main").getByRole("button", { name: "Create report" })).toBeVisible();
});

// #1358: on a PlayStation Portal the keyboard came up as the page opened. Nothing in the page asks
// for it; a field the device puts the cursor in by itself gives it back, and a touch still types.
for (const touch of [true, false]) {
  test.describe(touch ? "a touch screen" : "a computer", () => {
    test.use({ viewport: { width: 960, height: 540 }, hasTouch: touch, isMobile: touch });

    test(touch ? "Bug Report opens without the keyboard" : "Bug Report leaves the cursor alone", async ({ page }) => {
      await page.route(
        (u) => u.pathname.startsWith("/api/"),
        (route) => json(route, new URL(route.request().url()).pathname === "/api/jobs" ? [] : {}),
      );
      // The device's part: the first text field takes the cursor as soon as it is there.
      await page.addInitScript(() => {
        const seen = new MutationObserver(() => {
          const el = document.querySelector<HTMLElement>("#br-what-went-wrong");
          if (!el) return;
          seen.disconnect();
          setTimeout(() => {
            el.focus();
            document.documentElement.dataset.tried = "1";
          }, 200);
        });
        seen.observe(document, { childList: true, subtree: true });
      });
      await page.goto("/bug-report", { waitUntil: "domcontentloaded" });
      await expect(page.locator("html[data-tried]")).toHaveCount(1, { timeout: 30_000 });
      const what = page.getByRole("main").getByLabel("What went wrong?");
      if (!touch) return expect(what).toBeFocused();
      await expect(what).not.toBeFocused();
      await what.tap();
      await expect(what).toBeFocused();
      await page.keyboard.type("It froze");
      await expect(what).toHaveValue("It froze");
    });
  });
}

// #1358: on a PlayStation Portal's screen the three buttons left the text a narrow column.
for (const [width, height] of [[960, 540], [390, 844]] as const) {
  test(`"Where reports go" reads across the card at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.route(
      (u) => u.pathname.startsWith("/api/"),
      (route) => json(route, new URL(route.request().url()).pathname === "/api/version" ? { caps: {}, version: "14.0.19" } : {}),
    );
    await page.goto("/bug-report", { waitUntil: "domcontentloaded" });
    const card = page.getByTestId("br-where");
    await expect(card).toBeVisible({ timeout: 30_000 });
    const inner = (await card.boundingBox())!.width;
    const text = (await card.locator("p").first().boundingBox())!.width;
    expect(text / inner).toBeGreaterThan(0.8);
  });
}
