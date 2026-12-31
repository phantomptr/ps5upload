import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";

// Minion's Cheats, a real browser with the helper's API stood in for. Needs `npm run build:console`.
// #1451: on a phone the game's name stood in a column one word wide with the buttons over it, and
// three cheats shared a row, each cut to a few letters. #1453: remove one of a game's cheat files.

const ORIGIN = "http://console.test";
const GAME = "CUSA01589";
const LONG = "Infinite health, stamina and spell uses for the whole party, also in New Game Plus and in every downloadable chapter";

interface Mod { index: number; name: string; desc: string; button: boolean; on: boolean }
interface CheatFile { name: string; ours: boolean; mods: Omit<Mod, "index">[] }
const mod = (name: string, over: Partial<Mod> = {}) => ({ name, desc: "", button: false, on: false, ...over });

/** What the helper has: its files in order, each with its cheats and their switches. */
function files(): CheatFile[] {
  return [
    { name: "CUSA01589_01.02.json", ours: true, mods: [mod("God mode"), mod(LONG), mod("Inf Souls", { desc: "when spend_and get" })] },
    { name: "CUSA01589_1.00_another_author_with_a_long_name.shn", ours: true, mods: [mod("God mode"), mod("1 hit kill", { on: true })] },
    { name: "CUSA01589.xml", ours: false, mods: [mod("60 FPS")] },
  ];
}

async function open(page: Page, lang = "en", opts: { oldHelper?: boolean } = {}) {
  const state = { files: files(), removed: [] as unknown[] };
  await page.addInitScript((l) => {
    localStorage.setItem("ps5upload.console.tourSeen", "1");
    localStorage.setItem("ps5upload.console.lang", l);
  }, lang);
  const dist = (p: string) => readFileSync(resolve(process.cwd(), "dist-console", p), "utf8");
  const html = dist("index.html");
  await page.route(`${ORIGIN}/**`, async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (path === "/") return route.fulfill({ contentType: "text/html", body: html });
    if (path === `/strings/${lang}.json`) return route.fulfill({ contentType: "application/json", body: dist(path.slice(1)) });
    if (!path.startsWith("/api/") || path === "/api/events") return json({ error: "not_found" }, 404);
    if (path === "/api/token") return json({ token: "test" });
    if (path === "/api/status") return json({ version: "14.0.22", firmware: "13.60", model: "CFI-1008A", temp_c: 41, running: { title_id: GAME, app_id: 1 }, tz_min: 0 });
    if (path === "/api/cheats/status") return json({ engine: true, game: { title_id: GAME } });
    if (path === "/api/cheats/list") {
      const mods = state.files.flatMap((f) => f.mods).map((m, index) => ({ index, ...m }));
      return json({ mods, truncated: false, ...(opts.oldHelper ? {} : { files: state.files.map((f) => ({ name: f.name, cheats: f.mods.length, ours: f.ours })) }) });
    }
    if (path === "/api/cheats/delete_file") {
      const { file } = req.postDataJSON() as { file: string };
      const hit = state.files.find((f) => f.name === file);
      if (hit?.mods.some((m) => m.on)) return json({ error: "cheats_on" }, 409);
      state.removed.push(req.postDataJSON());
      state.files = state.files.filter((f) => f !== hit);
      return json({ ok: true });
    }
    if (path === "/api/cheats/toggle") {
      const { index, on } = req.postDataJSON() as { index: number; on: boolean };
      state.files.flatMap((f) => f.mods)[index].on = on;
      return json({ ok: true, on });
    }
    return json({});
  });
  await page.goto(`${ORIGIN}/`);
  await page.locator('[data-rail-id="cheats"]').click({ timeout: 20_000 });
  await expect(page.locator("[data-cheat-index]")).toHaveCount(6);
  await expect(page.locator("html")).toHaveAttribute("lang", new RegExp(`^${lang}`));
  return state;
}

/** Where the header's parts and the cheats are, and what of a cheat's name is cut. */
const measure = (page: Page) =>
  page.evaluate(() => {
    const box = (e: Element) => {
      const r = e.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width };
    };
    const card = document.querySelector(".cw-cheats-section .cw-game")!;
    return {
      page: document.documentElement.scrollWidth,
      card: box(card),
      text: box(card.querySelector(".cw-game-text")!),
      buttons: [...card.querySelectorAll("button")].map(box),
      removes: [...document.querySelectorAll('[data-action="cheats-file-remove"]')].map(box),
      cheats: [...document.querySelectorAll("[data-cheat-index]")].map((c) => {
        const name = c.querySelector(".cw-cheat-name")!;
        return { ...box(c), cut: name.scrollHeight - name.clientHeight > 1 || name.scrollWidth - name.clientWidth > 1, name: box(name), tag: box(c.querySelector(".cw-tag")!) };
      }),
    };
  });

for (const lang of ["en", "de", "ar"]) {
  test(`phone, ${lang}: one cheat a row with its whole name, and the header's buttons under the game's name`, async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await open(page, lang);
    for (const width of [320, 360, 390, 430]) {
      for (const size of ["75", "100", "130"]) {
        await page.setViewportSize({ width, height: 800 });
        await page.evaluate((s) => document.documentElement.setAttribute("data-text-size", s), size);
        const at = `${width} px, ${size} %`;
        const m = await measure(page);
        expect(m.page, at).toBeLessThanOrEqual(width);
        expect(m.text.width, at).toBeGreaterThan(m.card.width * 0.6);
        expect(m.buttons, at).toHaveLength(3);
        for (const b of m.buttons) {
          expect(b.top, at).toBeGreaterThanOrEqual(m.text.bottom);
          expect(b.left, at).toBeGreaterThanOrEqual(m.card.left);
          expect(b.right, at).toBeLessThanOrEqual(m.card.right);
          expect(b.bottom, at).toBeLessThanOrEqual(m.card.bottom);
        }
        for (const [i, c] of m.cheats.entries()) {
          expect(c.cut, `${at}, cheat ${i}`).toBe(false);
          expect(c.width, at).toBeGreaterThan(width * 0.85);
          expect(c.tag.right, at).toBeLessThanOrEqual(c.right);
          if (i > 0) expect(c.top, at).toBeGreaterThanOrEqual(m.cheats[i - 1].bottom);
        }
        for (const b of m.removes) {
          expect(b.left, at).toBeGreaterThanOrEqual(0);
          expect(b.right, at).toBeLessThanOrEqual(width);
        }
      }
    }
  });
}

test("phone: Home's running game has its buttons under its name too", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await open(page, "de");
  await page.locator('[data-rail-id="home"]').click();
  const card = page.locator(".cw-home .cw-game").first();
  await expect(card.locator('[data-action="close-game"]')).toBeVisible();
  for (const width of [320, 390]) {
    for (const size of ["75", "130"]) {
      await page.setViewportSize({ width, height: 800 });
      await page.evaluate((s) => document.documentElement.setAttribute("data-text-size", s), size);
      const at = `${width} px, ${size} %`;
      const box = (await card.boundingBox())!;
      const text = (await card.locator(".cw-game-text").boundingBox())!;
      expect(text.width, at).toBeGreaterThan(box.width * 0.6);
      for (const b of await card.locator("button").all()) {
        const r = (await b.boundingBox())!;
        expect(r.y, at).toBeGreaterThanOrEqual(text.y + text.height);
        expect(r.x + r.width, at).toBeLessThanOrEqual(box.x + box.width);
      }
    }
  }
});

test("phone, large text: a question with a long file name stays inside its window", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await open(page, "de");
  await page.evaluate(() => document.documentElement.setAttribute("data-text-size", "130"));
  await page.locator('[data-action="cheats-file-remove"]').nth(1).click();
  const ask = page.getByRole("alertdialog");
  const box = (await ask.boundingBox())!;
  expect(await ask.locator("h2").evaluate((h) => h.scrollWidth - h.clientWidth)).toBeLessThanOrEqual(0);
  for (const b of await ask.locator("button").all()) {
    const r = (await b.boundingBox())!;
    expect(r.x).toBeGreaterThanOrEqual(box.x);
    expect(r.x + r.width).toBeLessThanOrEqual(box.x + box.width);
  }
});

test("on a TV three cheats share a row and the buttons stay beside the game's name", async ({ page }) => {
  await page.setViewportSize({ width: 1540, height: 700 });
  await open(page);
  const m = await measure(page);
  expect(new Set(m.cheats.slice(0, 3).map((c) => Math.round(c.top))).size).toBe(1);
  for (const b of m.buttons) {
    expect(b.left).toBeGreaterThanOrEqual(m.text.right);
    expect(b.top).toBeLessThan(m.text.bottom);
  }
});

test("one cheat file goes after a question that names it; the other files' cheats stay as they are", async ({ page }) => {
  const state = await open(page);
  const group = (name: string) => page.locator(`[data-cheat-file="${name}"]`);
  const [first, second, other] = files().map((f) => f.name);
  // Another tool's file has no button.
  await expect(page.locator('[data-action="cheats-file-remove"]')).toHaveCount(2);
  await expect(group(other).locator('[data-action="cheats-file-remove"]')).toHaveCount(0);

  await group(first).locator('[data-action="cheats-file-remove"]').click();
  const ask = page.getByRole("alertdialog");
  await expect(ask).toContainText(`Remove ${first}?`);
  await ask.getByRole("button", { name: "Cancel" }).click();
  await expect(ask).toHaveCount(0);
  expect(state.removed).toEqual([]);

  await group(first).locator('[data-action="cheats-file-remove"]').click();
  await ask.getByRole("button", { name: "Remove" }).click();
  await expect(group(first)).toHaveCount(0);
  expect(state.removed).toEqual([{ title_id: GAME, file: first }]);
  await expect(group(second).getByRole("switch")).toHaveCount(2);
  await expect(group(second).getByRole("switch", { name: /1 hit kill/ })).toHaveAttribute("aria-checked", "true");
  await expect(group(other)).toBeVisible();
});

test("a file whose cheats are on stays, and the question says what to do", async ({ page }) => {
  const state = await open(page);
  const [, second] = files().map((f) => f.name);
  await page.locator(`[data-cheat-file="${second}"] [data-action="cheats-file-remove"]`).click();
  const ask = page.getByRole("alertdialog");
  await ask.getByRole("button", { name: "Remove" }).click();
  await expect(ask.getByRole("alert")).toHaveText(`Cheats of ${second} are on. Switch them off first, or close the game.`);
  expect(state.removed).toEqual([]);
});

test("without the files' names (an older helper) there is no button, and the list is as before", async ({ page }) => {
  await open(page, "en", { oldHelper: true });
  await expect(page.locator('[data-action="cheats-file-remove"]')).toHaveCount(0);
  await expect(page.locator(".cw-cheats")).toHaveCount(1);
});
