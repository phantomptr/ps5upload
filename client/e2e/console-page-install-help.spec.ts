import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";

// "Install through {computer}" and the size of the game cards (#1170) on the helper's own page, the
// helper's API stood in for. Needs `npm run build:console` first.

const PS5_AGENT =
  "Mozilla/5.0 (PlayStation; PlayStation 5/13.60) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.4 Safari/605.1.15";
const ORIGIN = "http://console.test";
const G = 1024 ** 3;
const ENGINE = "00112233445566778899aabbccddeeff";

test.use({ userAgent: PS5_AGENT, viewport: { width: 1920, height: 1080 } });

const pkg = (n: number) => ({
  kind: "pkg", path: `Games/g${n}.pkg`, name: `g${n}.pkg`, title: `Game ${n}`, title_id: `CUSA0000${n}`, content_id: `UP0000-CUSA0000${n}_00-TESTGAME00000000`,
  version: "1.00", category: "gd", type: "game", platform: "ps4", fw: "", fake: false, size: 12 * G, icon: "",
});

interface Console {
  offered: boolean;
  request: Record<string, unknown> | null;
  asked: unknown[];
  stopped: unknown[];
}

async function open(page: Page): Promise<{ c: Console; errors: string[] }> {
  const c: Console = { offered: true, request: null, asked: [], stopped: [] };
  const errors: string[] = [];
  await page.addInitScript(() => localStorage.setItem("ps5upload.console.tourSeen", "1"));
  page.on("pageerror", (e) => errors.push(e.message));
  const html = readFileSync(resolve(process.cwd(), "dist-console/index.html"), "utf8");
  await page.route(`${ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (!url.pathname.startsWith("/api/")) {
      if (url.pathname === "/" || url.pathname.endsWith(".html")) return route.fulfill({ contentType: "text/html", body: html });
      return route.fulfill({ status: 404, body: "" });
    }
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    const body = route.request().postData() ?? "";
    switch (url.pathname) {
      case "/api/token":
        return json({ token: "test" });
      case "/api/volumes":
        return json({ volumes: [{ path: "/data", mount_from: "/dev/ssd0.user", total_bytes: 800 * G, free_bytes: 163 * G, writable: true }] });
      case "/api/smb/shares":
        return json({ shares: [{ id: "3fa2c1d0", name: "NAS", host: "nas", share: "Games" }] });
      case "/api/fs/read":
        return body.includes("3fa2c1d0")
          ? route.fulfill({
              contentType: "application/octet-stream",
              body: JSON.stringify({ source: "3fa2c1d0", scanned: Math.floor(Date.now() / 1000), complete: true, stopped: null, entries: 9, items: [1, 2, 3, 4, 5, 6, 7, 8, 9].map(pkg) }),
            })
          : json({ error: "not_found" }, 404);
      case "/api/pkg/name":
        return json({ platform: "ps4", content_id: "", name: "Game 1", default_language: "TITLE", entries: [{ key: "TITLE", name: "Game 1" }], other_names: 0, refusal: null, max_bytes: 127, room: { default_name: 127, all_languages: 127, shared: null, languages: [] }, writable: true, on_share: true });
      case "/api/install-help":
        return json({ offers: c.offered ? [{ engine: ENGINE, name: "My NAS", shares: ["3fa2c1d0"] }] : [], requests: c.request ? [c.request] : [] });
      case "/api/install-help/request":
        c.asked.push(JSON.parse(body));
        c.request = { id: 7, engine: ENGINE, name: "My NAS", title: "Game 1", state: "running", percent: 41, part: 0, parts: 1, reason: "", note: "", stopping: false, bytes_done: 5 * G, bytes_total: 12 * G, elapsed_s: 65 };
        return json({ id: 7 });
      case "/api/install-help/cancel":
        c.stopped.push(JSON.parse(body));
        if (c.request) c.request = { ...c.request, stopping: true };
        return json({});
      default:
        return json({});
    }
  });
  await page.goto(`${ORIGIN}/`);
  await page.locator('[data-rail-id="games"]').click({ timeout: 20_000 });
  await expect(page.locator("[data-lib-key]")).toHaveCount(9, { timeout: 15_000 });
  return { c, errors };
}

const focusedText = (page: Page) => page.evaluate(() => (document.activeElement as HTMLElement | null)?.innerText ?? "");

test("a computer that offers is the first and focused choice; it shows how far it is, and Stop asks", async ({ page }) => {
  const { c, errors } = await open(page);
  await page.locator("[data-lib-key]").first().click();
  await page.locator('[data-action="lib-install-game"]').click();
  const through = page.locator('[data-action="lib-install-through"]');
  await expect(through).toBeFocused();
  // the PS5's own install is next to it, then Cancel
  await page.keyboard.press("ArrowRight");
  expect(await focusedText(page)).toContain("Let this PS5 install it");
  await page.keyboard.press("ArrowLeft");
  await expect(through).toBeFocused();
  // a PS4 package's new name goes with it
  await page.locator("[data-pkg-name-input]").fill("New name");
  await through.click();
  await expect(page.locator('[data-install-help-state="running"]').first()).toBeVisible();
  expect(c.asked).toEqual([{ engine: ENGINE, paths: ["smb://3fa2c1d0/Games/g1.pkg"], name: "Game 1", rename: "New name", rename_at: 0 }]);
  const line = page.locator('[data-install-help-state="running"]').first();
  await expect(line).toContainText("41%");
  await expect(line).toContainText("5.00 GiB of 12.0 GiB");
  await expect(line).toContainText("1m 5s elapsed");
  if (c.request) c.request = { ...c.request, bytes_done: 6 * G, percent: 50 };
  await expect(line).toContainText("/s", { timeout: 10_000 });

  await page.locator('[data-action="lib-ihelp-stop"]').first().click();
  await expect(page.getByRole("alertdialog")).toContainText("My NAS stops sending the game.");
  expect(c.stopped).toEqual([]);
  await page.getByRole("alertdialog").getByRole("button", { name: "Stop" }).click();
  await expect.poll(() => c.stopped).toEqual([{ id: 7 }]);
  expect(errors).toEqual([]);
});

// The page zooms with L3/R3: the TV's 1080 lines then hold far fewer of the page's.
for (const [width, height] of [[960, 540], [1280, 720], [800, 450]]) {
  test.describe(`${width}x${height}`, () => {
  test.use({ viewport: { width, height } });
  test(`the install dialog fits the page, its buttons in sight`, async ({ page }) => {
    const { errors } = await open(page);
    await page.locator("[data-lib-key]").first().click();
    await page.locator('[data-action="lib-install-game"]').click();
    const through = page.locator('[data-action="lib-install-through"]');
    await expect(through).toBeFocused();
    await expect(page.locator("[data-pkg-name-input]")).toBeAttached();
    const dialog = page.getByRole("alertdialog");
    const box = (await dialog.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(height);
    await expect(through).toBeInViewport({ ratio: 1 });
    // the name field is still reached, and then the buttons again
    await page.locator("[data-pkg-name-input]").focus();
    await page.locator("[data-pkg-name-input]").scrollIntoViewIfNeeded();
    await expect(page.locator("[data-pkg-name-input]")).toBeInViewport();
    await through.focus();
    await expect(through).toBeInViewport({ ratio: 1 });
    expect(errors).toEqual([]);
  });
  });
}

test("a computer that goes away leaves the PS5's own install", async ({ page }) => {
  const { c, errors } = await open(page);
  await page.locator("[data-lib-key]").first().click();
  await page.locator('[data-action="lib-install-game"]').click();
  await expect(page.locator('[data-action="lib-install-through"]')).toBeFocused();
  c.offered = false;
  await expect(page.locator('[data-action="lib-install-through"]')).toHaveCount(0, { timeout: 15_000 });
  expect(await focusedText(page)).toContain("Cancel");
  await expect(page.getByRole("alertdialog").getByRole("button", { name: "Install", exact: true })).toBeVisible();
  // and one that comes while the dialog is open is focused, unless focus was moved
  c.offered = true;
  await expect(page.locator('[data-action="lib-install-through"]')).toBeFocused({ timeout: 15_000 });
  expect(errors).toEqual([]);
});

test("the cards get smaller, and stay so", async ({ page }) => {
  const { errors } = await open(page);
  const perRow = () =>
    page.locator("[data-lib-key]").evaluateAll((els) => els.filter((e) => Math.abs(e.getBoundingClientRect().top - els[0].getBoundingClientRect().top) < 2).length);
  const big = await perRow();
  const button = page.locator('[data-action="cards-size"]');
  await button.click();
  await expect(button).toBeFocused();
  const medium = await perRow();
  await button.click();
  const small = await perRow();
  expect(medium).toBeGreaterThan(big);
  expect(small).toBeGreaterThan(medium);
  await page.reload();
  await page.locator('[data-rail-id="games"]').click({ timeout: 20_000 });
  await expect(button).toHaveAttribute("data-cards", "small");
  // nothing runs out of its card
  const spill = await page.locator(".cw-libgrid .cw-gcard").evaluateAll((els) => els.filter((e) => e.scrollWidth > e.clientWidth + 1).length);
  expect(spill).toBe(0);
  expect(errors).toEqual([]);
});
