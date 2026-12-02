import { expect, test, type Page } from "@playwright/test";

// #1061: a saved console is renamed from its tab's menu and from Manage PS5s, in a field that
// opens with its current name (Enter saves, Escape cancels, empty brings back the default name).
// The new name goes where every console list change goes: this browser's storage and the engine's
// console list (PUT /api/consoles/document), so it survives a reload and reaches other devices.
//
// RENAME_SHOTS_DIR=<dir> also saves screenshots there.

const A = { id: "console-a", name: "Living room", host: "192.168.0.5" };
const B = { id: "console-b", name: "Office", host: "192.168.0.6" };
const C = { id: "console-c", name: "Bedroom", host: "192.168.0.7" };
const KEY = "ps5upload.roster.v1";

type Profile = { id: string; name: string; host: string };

/** A fake engine that keeps the console list document like the real one (revisions, PUT). */
async function open(page: Page, profiles: Profile[], path = "/faq") {
  const engine = { rev: 1, profiles: profiles.map((p) => ({ ...p })) as Profile[], puts: 0 };
  await page.addInitScript(
    ([list, key]) => {
      // Only on the first load: a reload must find what the app itself saved.
      if (window.localStorage.getItem(key as string)) return;
      const all = list as Profile[];
      window.localStorage.setItem("ps5upload.host", all[0].host);
      window.localStorage.setItem(key as string, JSON.stringify({ profiles: all, active_id: all[0].id }));
    },
    [profiles, KEY] as const,
  );
  await page.route(
    (u) => u.pathname.startsWith("/api/"),
    async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/consoles/document") {
        if (route.request().method() === "PUT") {
          const body = JSON.parse(route.request().postData() ?? "{}");
          if (body.base_rev !== engine.rev) {
            return route.fulfill({
              status: 409,
              contentType: "application/json",
              body: JSON.stringify({ rev: engine.rev, value: { profiles: engine.profiles } }),
            });
          }
          engine.rev += 1;
          engine.puts += 1;
          engine.profiles = body.value.profiles;
          return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ rev: engine.rev }) });
        }
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ rev: engine.rev, value: { profiles: engine.profiles } }),
        });
      }
      // Every other engine route answers with nothing.
      return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    },
  );
  await page.goto(path, { waitUntil: "domcontentloaded" });
  return engine;
}

const tab = (page: Page, id: string) => page.locator(`[data-console-id="${id}"]:visible`);
const shown = (page: Page) =>
  page.locator("[data-console-id]:visible").evaluateAll((els) => els.map((el) => el.getAttribute("data-console-id")));
const savedNames = (page: Page) =>
  page.evaluate(
    (key) => (JSON.parse(localStorage.getItem(key) ?? "{}").profiles ?? []).map((p: { name: string }) => p.name),
    KEY,
  );
const engineNames = (engine: { profiles: Profile[] }) => engine.profiles.map((p) => p.name);

async function shot(page: Page, name: string) {
  const dir = process.env.RENAME_SHOTS_DIR;
  if (dir) await page.screenshot({ path: `${dir}/${name}.png` });
}

test("a console is renamed from its tab's menu, and the name is kept", async ({ page }) => {
  const engine = await open(page, [A, B, C]);
  await expect(tab(page, A.id)).toHaveAttribute("aria-current", "page", { timeout: 30_000 });

  const options = page.getByRole("button", { name: `Options for ${A.name}` }).and(page.locator(":visible"));
  await options.click();
  const menu = page.getByTestId("console-tab-menu");
  await expect(menu.getByRole("menuitem")).toHaveText(["Rename", "Move left", "Move right", "Remove"]);
  await menu.getByRole("menuitem", { name: "Rename" }).click();

  const field = page.getByRole("textbox", { name: `New name for ${A.name}` });
  await expect(field).toBeFocused();
  await expect(field).toHaveValue(A.name);
  await shot(page, "desktop-chip-rename-field");
  await field.fill("  Lounge PS5  ");
  await page.keyboard.press("Enter");

  await expect(tab(page, A.id)).toContainText("Lounge PS5");
  // Focus is back on the tab, which is still the console on show, in its place.
  await expect(tab(page, A.id)).toBeFocused();
  await expect(tab(page, A.id)).toHaveAttribute("aria-current", "page");
  expect(await shown(page)).toEqual([A.id, B.id, C.id]);
  expect(await savedNames(page)).toEqual(["Lounge PS5", B.name, C.name]);
  await expect.poll(() => engineNames(engine)).toEqual(["Lounge PS5", B.name, C.name]);
  await shot(page, "desktop-chip-renamed");

  // Escape puts the old name back; nothing is saved.
  await tab(page, B.id).click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Rename" }).click();
  const fieldB = page.getByRole("textbox", { name: `New name for ${B.name}` });
  await fieldB.fill("Not this");
  await page.keyboard.press("Escape");
  await expect(fieldB).toHaveCount(0);
  await expect(tab(page, B.id)).toContainText(B.name);
  expect(await savedNames(page)).toEqual(["Lounge PS5", B.name, C.name]);

  // An empty name brings back the default one.
  await tab(page, C.id).click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Rename" }).click();
  const fieldC = page.getByRole("textbox", { name: `New name for ${C.name}` });
  await expect(fieldC).toHaveAttribute("placeholder", `PS5 (${C.host})`);
  await fieldC.fill("   ");
  await page.getByTestId("console-tab-rename-editor").getByRole("button", { name: "Save" }).click();
  await expect(tab(page, C.id)).toContainText(`PS5 (${C.host})`);
  await expect.poll(() => engineNames(engine)).toEqual(["Lounge PS5", B.name, `PS5 (${C.host})`]);

  // A reload keeps it (and the engine's list agrees).
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(tab(page, A.id)).toContainText("Lounge PS5", { timeout: 30_000 });
  await expect(tab(page, C.id)).toContainText(`PS5 (${C.host})`);
  expect(await shown(page)).toEqual([A.id, B.id, C.id]);
});

test("a console is renamed in Manage PS5s, and the tab follows", async ({ page }) => {
  const engine = await open(page, [A, B]);
  await expect(tab(page, A.id)).toHaveAttribute("aria-current", "page", { timeout: 30_000 });

  // The picker at the top of the sidebar.
  await page.locator('[data-testid="roster-picker-trigger"]:visible').click();
  await page.getByTestId("roster-manage").click();
  const dialog = page.getByTestId("roster-manage-modal");
  await expect(dialog).toBeVisible();

  await dialog.getByRole("button", { name: `Rename ${B.name}` }).click();
  const field = dialog.getByRole("textbox", { name: `New name for ${B.name}` });
  await expect(field).toBeFocused();
  await expect(field).toHaveValue(B.name);

  // Escape closes the field, not the dialog.
  await field.fill("Nope");
  await page.keyboard.press("Escape");
  await expect(field).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: `Rename ${B.name}` })).toBeFocused();

  await page.keyboard.press("Enter");
  await field.fill("Study");
  await shot(page, "desktop-manage-rename-field");
  await page.keyboard.press("Enter");
  await expect(dialog.getByTestId("roster-name")).toHaveText([A.name, "Study"]);
  await expect(dialog.getByRole("button", { name: "Rename Study" })).toBeFocused();
  await shot(page, "desktop-manage-renamed");

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(tab(page, B.id)).toContainText("Study");
  // The console on show is still the same one.
  await expect(tab(page, A.id)).toHaveAttribute("aria-current", "page");
  await expect.poll(() => engineNames(engine)).toEqual([A.name, "Study"]);
});

test.describe("phone", () => {
  test.use({ viewport: { width: 360, height: 800 }, hasTouch: true, isMobile: true });

  const wider = (page: Page) =>
    page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

  test("renaming from a tab fits the screen", async ({ page }) => {
    const engine = await open(page, [A, B]);
    await expect(tab(page, A.id)).toHaveAttribute("aria-current", "page", { timeout: 30_000 });
    await page.getByRole("button", { name: `Options for ${A.name}` }).and(page.locator(":visible")).tap();
    await page.getByTestId("console-tab-menu").getByRole("menuitem", { name: "Rename" }).tap();

    const editor = page.getByTestId("console-tab-rename-editor");
    const box = (await editor.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(360);
    expect(await wider(page)).toBeLessThanOrEqual(0);
    // The buttons are big enough for a finger.
    const save = (await editor.getByRole("button", { name: "Save" }).boundingBox())!;
    expect(save.width).toBeGreaterThanOrEqual(28);
    await shot(page, "phone-chip-rename-field");

    await page.getByRole("textbox", { name: `New name for ${A.name}` }).fill("Lounge");
    await editor.getByRole("button", { name: "Save" }).tap();
    await expect(tab(page, A.id)).toContainText("Lounge");
    await expect.poll(() => engineNames(engine)).toEqual(["Lounge", B.name]);
    await shot(page, "phone-chip-renamed");
  });

  test("renaming in Manage PS5s fits the screen", async ({ page }) => {
    const engine = await open(page, [A, B], "/more");
    await page.locator('[data-testid="roster-picker-trigger"]:visible').tap();
    await page.getByTestId("roster-manage").tap();
    const dialog = page.getByTestId("roster-manage-modal");
    await dialog.getByRole("button", { name: `Rename ${B.name}` }).tap();
    const editor = dialog.getByTestId("roster-rename-editor");
    const box = (await editor.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(360);
    expect(await wider(page)).toBeLessThanOrEqual(0);
    await shot(page, "phone-manage-rename-field");

    await dialog.getByRole("textbox", { name: `New name for ${B.name}` }).fill("Study");
    await page.keyboard.press("Enter");
    await expect(dialog.getByTestId("roster-name")).toHaveText([A.name, "Study"]);
    await expect.poll(() => engineNames(engine)).toEqual([A.name, "Study"]);
    await shot(page, "phone-manage-renamed");
  });
});
