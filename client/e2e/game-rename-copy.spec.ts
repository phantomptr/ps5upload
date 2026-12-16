import { expect, test, type Page } from "@playwright/test";

// Rename… on a game page copy: canonical name, rename, and a refused name.

const ID = "PPSA01234";
const ROOT = "/games/PS5";
const GIB = 1024 ** 3;
const CANONICAL = "Astro - PPSA01234 - v01.000 - EU - BASE";
const copy = (name: string, type: string, size: number, pkg?: object) => ({
  root: ROOT,
  container: "",
  name,
  type,
  path: name,
  absolute_path: `${ROOT}/${name}`,
  size_bytes: size,
  added_ts: 1,
  ...(pkg ? { pkg } : {}),
});
const PKG = copy("dl_8231.pkg", "pkg", 12 * GIB, {
  kind: "base",
  kind_confident: true,
  version: "01.000",
  region: "Europe",
  content_id: `EP0000-${ID}_00-ASTRO0000000000`,
  complete: true,
  title: "Astro",
  title_id: ID,
});

/** Fakes an engine with one package copy; renaming to `taken` is refused. */
async function fakeEngine(page: Page, taken = "") {
  let copies = [PKG];
  const renames: { path: string; name: string }[] = [];
  await page.route(
    (u) => u.pathname.startsWith("/api/"),
    (route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      const json = (body: unknown, status = 200) =>
        route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
      const game = {
        game_id: ID,
        title: "Astro",
        platform: "PS5",
        sources: [],
        locations: copies,
        total_size_bytes: copies.reduce((n, c) => n + c.size_bytes, 0),
        copies: copies.length,
        is_duplicate: false,
        added_ts: 1,
      };
      if (path === "/api/collection/library")
        return json({
          summary: { total_games: 1, total_locations: copies.length, total_size_bytes: 1, duplicates_count: 0, reclaimable_bytes: 0 },
          games: { [ID]: game },
        });
      if (path === "/api/collection/settings")
        return json({ roots: [ROOT], refresh_secs: null, sweep_sidecars: false, trash_available: true });
      if (path === "/api/collection/scan") return json({ running: false, phase: "idle", done: 0, total: 0 });
      if (path === "/api/collection/check") return json({ checks: [] });
      if (path === `/api/games/${ID}`)
        return json({ title_id: ID, title: "Astro", platform: "PS5", cover: null, copies, consoles: [] });
      if (path === "/api/collection/rename" && route.request().method() === "GET") {
        const c = copies.find((x) => x.absolute_path === url.searchParams.get("path"))!;
        const stem = c.name.replace(/\.pkg$/, "");
        return json({
          path: c.absolute_path,
          name: c.name,
          stem,
          extension: ".pkg",
          folder: false,
          files: [c.name],
          canonical: CANONICAL,
          max_chars: 120,
        });
      }
      if (path === "/api/collection/rename") {
        const req = route.request().postDataJSON() as { path: string; name: string };
        if (req.name === taken)
          return json({ error: `${taken}.pkg is already in that folder`, code: "exists", copy: "dl_8231.pkg" }, 409);
        renames.push(req);
        const name = `${req.name}.pkg`;
        copies = copies.map((c) =>
          c.absolute_path === req.path ? { ...c, name, path: name, absolute_path: `${ROOT}/${name}` } : c,
        );
        return json({ path: `${ROOT}/${name}`, name, files: [name], changed: true });
      }
      return json({ error: "down" }, 503);
    },
  );
  return renames;
}

async function openRename(page: Page, name: string) {
  const row = page.getByTestId("game-copy").filter({ hasText: name });
  await row.getByRole("button", { name: "More actions for this copy" }).click({ timeout: 30_000 });
  await page.getByRole("menuitem", { name: "Rename…" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(`Rename “${name}”`);
  return dialog;
}

test("a copy is renamed to its canonical name from its menu", async ({ page }) => {
  const renames = await fakeEngine(page);
  await page.goto(`/games/${ID}`, { waitUntil: "domcontentloaded" });
  const dialog = await openRename(page, "dl_8231.pkg");
  const input = dialog.getByTestId("rename-copy-input");
  await expect(input).toHaveValue("dl_8231");
  await expect(dialog).toContainText(`${CANONICAL}.pkg`);
  // Disabled until the name changes.
  await expect(dialog.getByTestId("rename-copy-go")).toBeDisabled();
  await dialog.getByTestId("rename-copy-canonical").click();
  await expect(input).toHaveValue(CANONICAL);
  await expect(dialog.getByTestId("rename-copy-canonical")).toHaveText("Chosen");
  await dialog.getByTestId("rename-copy-go").click();
  await expect(dialog).toHaveCount(0);
  expect(renames).toEqual([{ path: PKG.absolute_path, name: CANONICAL }]);
  await expect(page.getByTestId("game-copy").filter({ hasText: `${CANONICAL}.pkg` })).toBeVisible();
});

test("a name that is taken is refused in the dialog, and the copy keeps its name", async ({ page }) => {
  const renames = await fakeEngine(page, "Astro");
  await page.goto(`/games/${ID}`, { waitUntil: "domcontentloaded" });
  const dialog = await openRename(page, "dl_8231.pkg");
  await dialog.getByTestId("rename-copy-input").fill("Astro");
  await dialog.getByTestId("rename-copy-input").press("Enter");
  await expect(dialog.getByTestId("rename-copy-error")).toContainText("already has this name");
  await expect(dialog).toBeVisible();
  expect(renames).toEqual([]);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByTestId("game-copy").filter({ hasText: "dl_8231.pkg" })).toBeVisible();
});
