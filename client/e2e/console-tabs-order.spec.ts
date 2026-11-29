import { expect, test, type Page } from "@playwright/test";

// #1011: the console tabs at the top of the window can be put in order (dragged, or moved from a
// tab's menu), a console can be removed from its tab (after the usual question), and the "+"
// that adds a console is there with a single console too.

const A = { id: "console-a", name: "Living room", host: "192.168.0.5" };
const B = { id: "console-b", name: "Office", host: "192.168.0.6" };
const C = { id: "console-c", name: "Bedroom", host: "192.168.0.7" };
const KEY = "ps5upload.roster.v1";

async function open(page: Page, profiles: (typeof A)[]) {
  await page.addInitScript(
    ([list, key]) => {
      // Only on the first load: a reload must find what the app itself saved.
      if (window.localStorage.getItem(key as string)) return;
      const all = list as { id: string; host: string }[];
      window.localStorage.setItem("ps5upload.host", all[0].host);
      window.localStorage.setItem(key as string, JSON.stringify({ profiles: all, active_id: all[0].id }));
    },
    [profiles, KEY] as const,
  );
  // No engine here: every engine route answers with nothing.
  await page.route(
    (u) => u.pathname.startsWith("/api/"),
    (route) => route.fulfill({ status: 200, contentType: "application/json", body: "{}" }),
  );
  await page.goto("/faq", { waitUntil: "domcontentloaded" });
  await expect(page.locator(`[data-console-id="${profiles[0].id}"]:visible`)).toHaveAttribute(
    "aria-current",
    "page",
    { timeout: 30_000 },
  );
}

/** The tabs on show, in order. */
const shown = (page: Page) =>
  page.locator("[data-console-id]:visible").evaluateAll((els) => els.map((el) => el.getAttribute("data-console-id")));
const saved = (page: Page) =>
  page.evaluate(
    (key) => (JSON.parse(localStorage.getItem(key) ?? "{}").profiles ?? []).map((p: { id: string }) => p.id),
    KEY,
  );

test("one console: its tab and the + are there", async ({ page }) => {
  await open(page, [A]);
  await expect(page.getByRole("button", { name: "Add a console" }).and(page.locator(":visible"))).toBeVisible();
  // Nothing to put in order with one console: the menu only removes.
  await page.getByRole("button", { name: `Options for ${A.name}` }).and(page.locator(":visible")).click();
  const menu = page.getByTestId("console-tab-menu");
  await expect(menu.getByRole("menuitem")).toHaveText(["Remove"]);
});

test("a tab is moved from its menu with the keyboard, and the order is kept", async ({ page }) => {
  await open(page, [A, B, C]);
  expect(await shown(page)).toEqual([A.id, B.id, C.id]);

  const options = page.getByRole("button", { name: `Options for ${A.name}` }).and(page.locator(":visible"));
  await options.focus();
  await page.keyboard.press("Enter");
  const menu = page.getByTestId("console-tab-menu");
  await expect(menu.getByRole("menuitem")).toHaveText(["Move left", "Move right", "Remove"]);
  // The first tab has nothing to its left.
  await expect(menu.getByRole("menuitem", { name: "Move left" })).toBeDisabled();
  // Focus is on the first item that can be used.
  await expect(menu.getByRole("menuitem", { name: "Move right" })).toBeFocused();
  await page.keyboard.press("Enter");

  await expect.poll(() => shown(page)).toEqual([B.id, A.id, C.id]);
  expect(await saved(page)).toEqual([B.id, A.id, C.id]);
  // The menu is closed, focus is back on its button, and the console on show is the same.
  await expect(menu).toHaveCount(0);
  await expect(options).toBeFocused();
  await expect(page.locator(`[data-console-id="${A.id}"]:visible`)).toHaveAttribute("aria-current", "page");

  // Escape closes without doing anything.
  await page.keyboard.press("Enter");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  expect(await shown(page)).toEqual([B.id, A.id, C.id]);

  await page.reload({ waitUntil: "domcontentloaded" });
  await expect.poll(() => shown(page), { timeout: 30_000 }).toEqual([B.id, A.id, C.id]);
});

test("a tab is dragged to a new place, and a plain click still switches console", async ({ page }) => {
  await open(page, [A, B, C]);
  const tab = (id: string) => page.locator(`[data-console-id="${id}"]:visible`);
  const from = (await tab(C.id).boundingBox())!;
  const to = (await tab(A.id).boundingBox())!;

  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 - 20, from.y + from.height / 2, { steps: 3 });
  await page.mouse.move(to.x + 10, to.y + to.height / 2, { steps: 8 });
  await page.mouse.up();

  await expect.poll(() => shown(page)).toEqual([C.id, A.id, B.id]);
  expect(await saved(page)).toEqual([C.id, A.id, B.id]);
  // Dropping it did not also switch to the dragged console.
  await expect(tab(A.id)).toHaveAttribute("aria-current", "page");

  await tab(B.id).click();
  await expect(tab(B.id)).toHaveAttribute("aria-current", "page");
});

test("a console is removed from its tab only after the question", async ({ page }) => {
  await open(page, [A, B, C]);
  // A right-click on any tab opens its menu, also one that is not on show.
  await page.locator(`[data-console-id="${C.id}"]:visible`).click({ button: "right" });
  const menu = page.getByTestId("console-tab-menu");
  await menu.getByRole("menuitem", { name: "Remove" }).click();

  const question = page.getByRole("alertdialog");
  await expect(question).toContainText(`Remove "${C.name}"?`);
  // Nothing is removed yet.
  expect(await saved(page)).toEqual([A.id, B.id, C.id]);
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(question).toHaveCount(0);
  expect(await shown(page)).toEqual([A.id, B.id, C.id]);

  await page.locator(`[data-console-id="${C.id}"]:visible`).click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Remove" }).click();
  await question.getByRole("button", { name: "Remove" }).click();
  await expect.poll(() => shown(page)).toEqual([A.id, B.id]);
  expect(await saved(page)).toEqual([A.id, B.id]);
});

test.describe("phone", () => {
  test.use({ viewport: { width: 360, height: 800 }, hasTouch: true, isMobile: true });

  test("one console: the strip and its menu stay inside the screen", async ({ page }) => {
    await open(page, [A]);
    const wider = () =>
      page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    await expect.poll(wider).toBeLessThanOrEqual(0);
    await expect(page.getByRole("button", { name: "Add a console" }).and(page.locator(":visible"))).toBeVisible();

    const options = page.getByRole("button", { name: `Options for ${A.name}` }).and(page.locator(":visible"));
    const box = (await options.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(36);
    expect(box.height).toBeGreaterThanOrEqual(36);
    await options.tap();
    const menu = (await page.getByTestId("console-tab-menu").boundingBox())!;
    expect(menu.x).toBeGreaterThanOrEqual(0);
    expect(menu.x + menu.width).toBeLessThanOrEqual(360);
    expect(menu.y + menu.height).toBeLessThanOrEqual(800);
    expect(await wider()).toBeLessThanOrEqual(0);
  });
});
