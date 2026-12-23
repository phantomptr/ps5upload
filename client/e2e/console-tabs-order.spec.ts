import { expect, test, type Page } from "@playwright/test";

// #1011: the consoles in the sidebar can be put in order (dragged, or moved from a row's menu), and
// a console can be removed from its row (after the usual question).

const A = { id: "console-a", name: "Living room", host: "192.168.0.5" };
const B = { id: "console-b", name: "Office", host: "192.168.0.6" };
const C = { id: "console-c", name: "Bedroom", host: "192.168.0.7" };
const KEY = "ps5upload.roster.v1";

async function open(page: Page, profiles: (typeof A)[], strip = true) {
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
  if (!strip) {
    await expect(page.getByRole("main")).toBeVisible({ timeout: 30_000 });
    return;
  }
  await expect(page.locator(`[data-console-id="${profiles[0].id}"]:visible`)).toHaveAttribute(
    "aria-current",
    "true",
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

test("one console: it is named once, with nothing to switch to", async ({ page }) => {
  await open(page, [A]);
  await expect(page.locator("[data-console-id]:visible")).toHaveCount(1);
  await expect(page.getByText(A.name, { exact: true }).and(page.locator(":visible"))).toHaveCount(1);
});

test("Alt and a number switches, and the page stays the same", async ({ page }) => {
  await open(page, [A, B, C]);
  await page.keyboard.press("Alt+3");
  await expect(page.locator(`[data-console-id="${C.id}"]:visible`)).toHaveAttribute("aria-current", "true");
  await expect(page).toHaveURL(/\/faq$/);
  // Not while typing: Alt makes characters on a Mac.
  await page.locator("[data-scroll-root]:visible").getByPlaceholder("Search the FAQ…").press("Alt+1");
  await expect(page.locator(`[data-console-id="${C.id}"]:visible`)).toHaveAttribute("aria-current", "true");
});

test("a tab is moved from its menu with the keyboard, and the order is kept", async ({ page }) => {
  await open(page, [A, B, C]);
  expect(await shown(page)).toEqual([A.id, B.id, C.id]);

  const options = page.getByRole("button", { name: `Options for ${A.name}` }).and(page.locator(":visible"));
  await options.focus();
  await page.keyboard.press("Enter");
  const menu = page.getByTestId("console-menu");
  await expect(menu.getByRole("menuitem")).toHaveText(["Rename", "Move up", "Move down", "Add a PS5", "Remove"]);
  // The first tab has nothing above it.
  await expect(menu.getByRole("menuitem", { name: "Move up" })).toBeDisabled();
  // Focus is on the first item that can be used (Rename, #1061); the arrow skips Move up.
  await expect(menu.getByRole("menuitem", { name: "Rename" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: "Move down" })).toBeFocused();
  await page.keyboard.press("Enter");

  await expect.poll(() => shown(page)).toEqual([B.id, A.id, C.id]);
  expect(await saved(page)).toEqual([B.id, A.id, C.id]);
  // The menu is closed, focus is back on its button, and the console on show is the same.
  await expect(menu).toHaveCount(0);
  await expect(options).toBeFocused();
  await expect(page.locator(`[data-console-id="${A.id}"]:visible`)).toHaveAttribute("aria-current", "true");

  // Escape closes without doing anything.
  await page.keyboard.press("Enter");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  expect(await shown(page)).toEqual([B.id, A.id, C.id]);

  await page.reload({ waitUntil: "domcontentloaded" });
  await expect.poll(() => shown(page), { timeout: 30_000 }).toEqual([B.id, A.id, C.id]);
});

test("a console is dragged to a new place, and a plain click still switches", async ({ page }) => {
  await open(page, [A, B, C]);
  const row = (id: string) => page.locator(`[data-console-id="${id}"]:visible`);
  const from = (await row(C.id).boundingBox())!;
  const to = (await row(A.id).boundingBox())!;
  const x = from.x + from.width / 2;
  await page.mouse.move(x, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(x, from.y - 4, { steps: 3 });
  await page.mouse.move(x, to.y + to.height / 2 - 4, { steps: 8 });
  await page.mouse.up();
  // A drag moves the console; it does not select the names.
  expect(await page.evaluate(() => String(window.getSelection() ?? ""))).toBe("");

  await expect.poll(() => shown(page)).toEqual([C.id, A.id, B.id]);
  expect(await saved(page)).toEqual([C.id, A.id, B.id]);
  // Dropping it did not also switch to the dragged console.
  await expect(row(A.id)).toHaveAttribute("aria-current", "true");

  await row(B.id).click();
  await expect(row(B.id)).toHaveAttribute("aria-current", "true");
});

test("a console is removed from its tab only after the question", async ({ page }) => {
  await open(page, [A, B, C]);
  // A right-click on any tab opens its menu, also one that is not on show.
  await page.locator(`[data-console-id="${C.id}"]:visible`).click({ button: "right" });
  const menu = page.getByTestId("console-menu");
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

  test("one tap on the other console's badge switches; the name opens the list", async ({ page }) => {
    await open(page, [A, B]);
    const wider = () =>
      page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    await expect.poll(wider).toBeLessThanOrEqual(0);
    const badge = page.locator(`[data-console-id="${B.id}"]:visible`);
    const box = (await badge.boundingBox())!;
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
    await badge.tap();
    await expect(page.locator(`[data-console-id="${B.id}"]:visible`)).toHaveAttribute("aria-current", "true");

    await page.locator('[data-testid="roster-picker-trigger"]:visible').tap();
    const sheet = page.getByTestId("console-sheet");
    await expect(sheet.locator("[data-sheet-console]")).toHaveCount(2);
    await sheet.locator(`[data-sheet-console="${A.id}"]`).tap();
    await expect(sheet).toHaveCount(0);
    await expect(page.locator(`[data-console-id="${A.id}"]:visible`)).toHaveAttribute("aria-current", "true");
    expect(await wider()).toBeLessThanOrEqual(0);
  });
});

test.describe("a tablet", () => {
  test.use({ viewport: { width: 1024, height: 768 }, hasTouch: true });

  test("a long press opens a row's menu and does not switch", async ({ page }) => {
    await open(page, [A, B]);
    const row = page.locator(`[data-console-tab="${B.id}"]:visible`);
    const box = (await row.boundingBox())!;
    const at = { pointerId: 7, pointerType: "touch", clientX: box.x + 60, clientY: box.y + box.height / 2, bubbles: true };
    await row.dispatchEvent("pointerdown", at);
    await expect(page.getByTestId("console-menu")).toBeVisible();
    await row.dispatchEvent("pointerup", at);
    await expect(page.locator(`[data-console-id="${A.id}"]:visible`)).toHaveAttribute("aria-current", "true");
  });
});
