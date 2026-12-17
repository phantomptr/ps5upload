import { expect, test, type Page } from "@playwright/test";

// Settings in two tabs: App (this device, every console) and This PS5 (one console's own settings,
// the one picked in the tabs at the top). Each console keeps its own value, and a deep link opens a
// given console.

const A = { id: "console-a", name: "Living room", host: "192.168.0.5", settings: { rest_after_upload: true } };
const B = { id: "console-b", name: "Office", host: "192.168.0.6" };

async function setUp(page: Page) {
  await page.addInitScript(
    ([a, b]) => {
      if (window.localStorage.getItem("ps5upload.roster.v1")) return;
      window.localStorage.setItem("ps5upload.host", a.host);
      window.localStorage.setItem("ps5upload.roster.v1", JSON.stringify({ profiles: [a, b], active_id: a.id }));
    },
    [A, B] as const,
  );
  // No engine here: every engine route answers with nothing. The console list's and the devices'
  // sync routes answer "not here", as an engine without them does: an empty object from them was
  // taken for a list to merge in the background while this test clicked, which now and then put
  // the stored values back on CI.
  const SYNC = ["/api/consoles", "/api/mesh/", "/api/shared/"];
  await page.route(
    (u) => u.pathname.startsWith("/api/"),
    (route) => {
      const path = new URL(route.request().url()).pathname;
      if (SYNC.some((p) => path.startsWith(p))) {
        return route.fulfill({ status: 404, contentType: "application/json", body: '{"error":"not found"}' });
      }
      return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    },
  );
}

const main = (page: Page) => page.locator("[data-scroll-root]:visible");
const restSwitch = (page: Page) =>
  main(page).getByRole("switch", { name: /Put the PS5 in rest mode after uploads finish/ });

/** The console whose settings are on screen. */
const shown = (page: Page) => main(page).getByTestId("settings-ps5-name");

/** Presses a console's tab at the top and waits until its settings are the ones on screen (they are
 *  drawn a moment later: a click before that would change the other console's). */
async function pick(page: Page, c: { id: string; name: string }) {
  // (A hidden copy of each console's screen is kept: only the one on show.)
  await page.locator(`[data-console-id="${c.id}"]:visible`).click();
  await expect(shown(page)).toContainText(c.name);
}

for (const width of [1280, 412]) {
  test(`App and This PS5 tabs, each console its own (${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await setUp(page);
    await page.goto("/settings", { waitUntil: "domcontentloaded" });

    const tabs = main(page).getByRole("tablist", { name: "Settings" });
    await expect(tabs.getByRole("tab", { name: "App" })).toHaveAttribute("aria-selected", "true", { timeout: 30_000 });
    await expect(main(page).getByTestId("settings-app")).toBeVisible();
    await expect(restSwitch(page)).toHaveCount(0);

    await tabs.getByRole("tab", { name: "This PS5" }).click();
    await expect(page).toHaveURL(/tab=ps5/);
    await expect(shown(page)).toContainText(A.name);
    await expect(main(page).locator(`option[value="${B.id}"]`)).toHaveCount(0);
    await expect(restSwitch(page)).toHaveAttribute("aria-checked", "true");

    // Office has no value of its own: the default (off). Turning it on leaves Living room alone.
    await pick(page, B);
    await expect(restSwitch(page)).toHaveAttribute("aria-checked", "false");
    await restSwitch(page).click();
    await expect(restSwitch(page)).toHaveAttribute("aria-checked", "true");
    await pick(page, A);
    await expect(restSwitch(page)).toHaveAttribute("aria-checked", "true");
    await restSwitch(page).click();
    await expect(restSwitch(page)).toHaveAttribute("aria-checked", "false");
    await pick(page, B);
    await expect(restSwitch(page)).toHaveAttribute("aria-checked", "true");

    // Kept with each console's profile. Saving can land a moment after the click (CI failed reading
    // it at once), so wait for the stored values rather than read them a single time.
    await expect
      .poll(
        async () => {
          const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("ps5upload.roster.v1") ?? "{}"));
          const byId = Object.fromEntries(
            ((saved.profiles ?? []) as { id: string; settings?: { rest_after_upload?: boolean } }[]).map((p) => [
              p.id,
              p.settings,
            ]),
          );
          return [byId[A.id]?.rest_after_upload, byId[B.id]?.rest_after_upload];
        },
        { timeout: 10_000 },
      )
      .toEqual([false, true]);

    // What a person sees after coming back: each console's own value, read from the switch.
    await page.reload({ waitUntil: "domcontentloaded" });
    await pick(page, A);
    await expect(restSwitch(page)).toHaveAttribute("aria-checked", "false");
    await pick(page, B);
    await expect(restSwitch(page)).toHaveAttribute("aria-checked", "true");

    // No sideways scroll on a phone.
    const overflow = await main(page).evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  });
}

test("deep links: ?tab=ps5&console= opens that console, #tailscale opens App", async ({ page }) => {
  await setUp(page);
  await page.goto(`/settings?tab=ps5&console=${B.id}`, { waitUntil: "domcontentloaded" });
  await expect(shown(page)).toContainText(B.name, { timeout: 30_000 });
  // The tab at the top follows the link, and one pressed after it wins.
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("ps5upload.roster.v1") ?? "{}").active_id)).toBe(B.id);
  // (Again until it takes: the first press can come before the page that just loaded listens.)
  await expect(() => pick(page, A)).toPass({ timeout: 30_000 });

  await page.goto("/settings#tailscale", { waitUntil: "domcontentloaded" });
  await expect(main(page).getByTestId("settings-app")).toBeVisible({ timeout: 30_000 });
  await expect(main(page).getByText("Tailscale on this device")).toBeVisible();
});

test("Connection links to This PS5 for the selected console", async ({ page }) => {
  await setUp(page);
  await page.goto("/connection", { waitUntil: "domcontentloaded" });
  // Consoles: one card per PS5, each with its own link.
  await main(page)
    .locator(`[data-console="${A.id}"]`)
    .getByRole("button", { name: "Settings for this PS5" })
    .click({ timeout: 30_000 });
  await expect(page).toHaveURL(/\/settings\?tab=ps5/);
  await expect(shown(page)).toContainText(A.name);
});

test("Play › Another device is for the console tab picked at the top, and stays on it", async ({ page }) => {
  await setUp(page);
  const tabOf = (c: { id: string }) => page.locator(`[data-console-id="${c.id}"]:visible`);
  const forWhom = main(page).getByTestId("pfd-for");
  // Office was left on another page, and its Play on Play here.
  await page.goto("/play?mode=mine", { waitUntil: "domcontentloaded" });
  await tabOf(B).click({ timeout: 30_000 });
  await page.goto("/play?mode=mine", { waitUntil: "domcontentloaded" });
  await page.goto("/settings", { waitUntil: "domcontentloaded" });
  await tabOf(A).click({ timeout: 30_000 });

  await page.goto("/play?mode=device", { waitUntil: "domcontentloaded" });
  await expect(forWhom).toHaveText(`For ${A.name}`, { timeout: 30_000 });
  await expect(main(page).getByTestId("pfd").locator("select")).toHaveCount(0);
  await tabOf(B).click();
  await expect(forWhom).toHaveText(`For ${B.name}`);
  await expect(page).toHaveURL(/\/play$/);
  await tabOf(A).click();
  await expect(forWhom).toHaveText(`For ${A.name}`);
});
