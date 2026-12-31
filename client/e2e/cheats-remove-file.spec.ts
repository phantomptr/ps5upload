import { expect, test, type Page } from "@playwright/test";

import { routeEngine, seedConsole } from "./fixtures/engine";

// #1453: Cheats could only remove all of a game's cheat files at once. And (#1451) the screen on a phone:
// nothing past the edge, a cheat's whole name, at each text size.

const GAME = "CUSA01589";
const LONG = "Infinite health, stamina and spell uses for the whole party, also in New Game Plus and in every downloadable chapter";
const A = "CUSA01589_01.02.json";
const B = "CUSA01589_1.00_another_author_with_a_long_name.shn";

async function open(page: Page, opts: { lang?: string; oldHelper?: boolean; running?: boolean } = {}) {
  const calls: { path: string; body: unknown }[] = [];
  let files = [
    { name: A, ours: true, mods: ["God mode", LONG] },
    { name: B, ours: true, mods: ["1 hit kill"] },
    { name: "CUSA01589.xml", ours: false, mods: ["60 FPS"] },
  ];
  await seedConsole(page);
  await page.addInitScript((l) => window.localStorage.setItem("ps5upload.lang", l), opts.lang ?? "en");
  await routeEngine(page, (path, req) => {
    if (req.method() === "POST" && path.startsWith("/api/ps5/cheats/")) calls.push({ path, body: req.postDataJSON() });
    if (path === "/api/version") return { version: "14.0.22", caps: {} };
    if (path === "/api/ps5/status")
      return { ok: true, version: "14.0.22", ucred_elevated: true, ps5_kernel: "releases/10.00", instance_id: 1, command_count: 1 };
    if (path === "/api/ps5/apps/installed") return { titles: [{ title_id: GAME, title_name: "DARK SOULS II" }], incomplete: false };
    if (path === "/api/ps5/cheats/status")
      return { enabled: true, patches_last: 0, patches_total: 0, game_running: !!opts.running, game_title_id: opts.running ? GAME : "", game_pid: 0 };
    if (path === "/api/ps5/cheats/list")
      return { titles: files.length ? [{ title_id: GAME, name: "DARK SOULS II", version: "", formats: ["json"], enabled: 1, running: !!opts.running }] : [] };
    if (path === "/api/ps5/cheats/get")
      return {
        mods: files.flatMap((f) => f.mods).map((name, index) => ({ index, name, desc: "", type: "checkbox", on: name === "1 hit kill" })),
        ...(opts.oldHelper ? {} : { files: files.map((f) => ({ name: f.name, cheats: f.mods.length, ours: f.ours })) }),
      };
    if (path === "/api/ps5/cheats/repos/search") return { entries: [] };
    if (path === "/api/ps5/cheats/delete-file") {
      files = files.filter((f) => f.name !== (req.postDataJSON() as { file: string }).file);
      return { ok: true };
    }
    return undefined;
  });
  await page.goto("/cheats", { waitUntil: "domcontentloaded" });
  return calls;
}

const group = (page: Page, name: string) => page.locator(`[data-cheat-file="${name}"]`);

test("one file goes after a question that names it, and the others stay", async ({ page }) => {
  const calls = await open(page);
  await expect(group(page, A)).toBeVisible({ timeout: 60_000 });
  // Another tool's file has no button.
  await expect(group(page, "CUSA01589.xml").getByRole("button")).toHaveCount(0);
  await group(page, A).getByRole("button", { name: `Remove: ${A}` }).click();
  const ask = page.getByRole("alertdialog").filter({ hasText: `Remove ${A}?` });
  await expect(ask).toBeVisible();
  expect(calls).toEqual([]);
  await ask.getByRole("button", { name: "Remove" }).click();
  await expect(group(page, A)).toHaveCount(0);
  await expect(group(page, B).getByRole("switch")).toHaveAttribute("aria-checked", "true");
  expect(calls).toEqual([{ path: "/api/ps5/cheats/delete-file", body: { addr: expect.stringContaining("192.168.1.100"), title_id: GAME, file: A } }]);
});

test("a file whose cheats are on in the running game says what to do and stays", async ({ page }) => {
  const calls = await open(page, { running: true });
  await group(page, B).getByRole("button", { name: `Remove: ${B}` }).click({ timeout: 60_000 });
  await expect(page.getByText(`Cheats of ${B} are on. Switch them off first, or close the game.`)).toBeVisible();
  expect(calls).toEqual([]);
});

test("an older helper: no button for one file", async ({ page }) => {
  await open(page, { oldHelper: true });
  await expect(page.getByText("60 FPS")).toBeVisible({ timeout: 60_000 });
  await expect(page.locator("[data-cheat-file]")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Remove:/ })).toHaveCount(0);
});

for (const lang of ["en", "de", "ar"]) {
  test(`phone, ${lang}: nothing runs past the edge and a cheat's name is whole`, async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await open(page, { lang, running: true });
    await page.getByText("DARK SOULS II").last().click({ timeout: 60_000 });
    await expect(group(page, A)).toBeVisible();
    for (const [width, px] of [320, 360, 390, 430].flatMap((w) => [12.6, 18, 22.5].map((p) => [w, p]))) {
      await page.setViewportSize({ width, height: 800 });
      // Settings › Text size: 70, 100 and 125 % (state/uiScale.ts).
      await page.evaluate((p) => document.documentElement.style.setProperty("--ui-base-size", `${p}px`), px);
      const m = await page.evaluate(() => ({
        page: document.documentElement.scrollWidth,
        out: [...document.querySelectorAll("main button, main [role=switch], main h1, main [data-cheat-file] span")]
          .filter((e) => e.getClientRects().length > 0)
          .filter((e) => e.getBoundingClientRect().right > innerWidth + 1 || e.getBoundingClientRect().left < -1)
          .map((e) => e.textContent),
      }));
      expect.soft(m, `${width} px, text ${px} px`).toEqual({ page: width, out: [] });
    }
  });
}
