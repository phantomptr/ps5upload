import { expect, test, type Page } from "@playwright/test";

// Deleting a copy from a game's page when it is on a saved server: the last item of its menu, a
// question that names the copy, its size and the server, and the row gone at once. A server has
// no Trash, so it needs no setting; what the server refuses is said in plain words.

const ID = "PPSA01234";
const ROOT = "remote://nas-1/games/PS5";
const GIB = 1024 ** 3;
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
const PKG = copy("Astro_A0100.pkg", "pkg", 12 * GIB, {
  kind: "base",
  version: "01.000",
  content_id: `UP0000-${ID}_00-ASTRO0000000000`,
  complete: true,
  title: "Astro",
});
const IMAGE = copy("Astro.ffpfsc", "mount.ffpfsc", 9 * GIB);

/** An engine whose copies are on "My NAS"; `refuse` makes the server refuse the delete. */
async function fakeEngine(page: Page, refuse = false) {
  let copies = [PKG, IMAGE];
  const applied: string[] = [];
  let asked: string[] = [];
  await page.route(
    (u) => u.pathname.startsWith("/api/"),
    (route) => {
      const path = new URL(route.request().url()).pathname;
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
        is_duplicate: copies.length > 1,
        added_ts: 1,
      };
      if (path === "/api/collection/library")
        return json({
          summary: { total_games: 1, total_locations: copies.length, total_size_bytes: 1, duplicates_count: 0, reclaimable_bytes: 0 },
          games: { [ID]: game },
        });
      // As in Docker: no Trash here, and deleting for good is off.
      if (path === "/api/collection/settings")
        return json({ roots: [ROOT], refresh_secs: null, sweep_sidecars: false, trash_available: false, allow_permanent_delete: false });
      if (path === "/api/collection/scan") return json({ running: false, phase: "idle", done: 0, total: 0 });
      if (path === "/api/collection/check") return json({ checks: [] });
      if (path === `/api/games/${ID}`) return json({ title_id: ID, title: "Astro", platform: "PS5", cover: null, copies, consoles: [] });
      if (path === "/api/collection/trash/preview") {
        asked = (route.request().postDataJSON() as { paths: string[] }).paths;
        const items = copies
          .filter((c) => asked.includes(c.absolute_path))
          .map((c) => ({ path: c.absolute_path, name: c.name, game_id: ID, title: "Astro", size_bytes: c.size_bytes, folder: false, mode: "delete", server: "My NAS" }));
        return json({ token: "t", items, total_bytes: items.reduce((n, i) => n + i.size_bytes, 0), available: true, mode: "delete" });
      }
      if (path === "/api/collection/trash/apply") {
        if (refuse) {
          const c = copies.find((x) => x.absolute_path === asked[0])!;
          return json({
            moved: [],
            failed: [`${c.absolute_path}: STATUS_ACCESS_DENIED`],
            problems: [{ path: c.absolute_path, name: c.name, code: "read_only", error: "STATUS_ACCESS_DENIED", server: "My NAS", removed_count: 0, left_count: 1, removed: [], left: [c.name] }],
          });
        }
        applied.push(...asked);
        copies = copies.filter((c) => !asked.includes(c.absolute_path));
        return json({ moved: asked, failed: [], problems: [] });
      }
      return json({ error: "down" }, 503);
    },
  );
  return applied;
}

async function openMenu(page: Page, name: string) {
  const row = page.getByTestId("game-copy").filter({ hasText: name });
  await row.getByRole("button", { name: "More actions for this copy" }).click({ timeout: 30_000 });
  return row;
}

for (const [size, viewport] of [
  ["a computer", { width: 1440, height: 900 }],
  ["a phone", { width: 390, height: 844 }],
] as const) {
  test(`a copy on a server can be deleted from its menu on ${size}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const applied = await fakeEngine(page);
    await page.goto(`/games/${ID}`, { waitUntil: "domcontentloaded" });
    const row = await openMenu(page, "Astro_A0100.pkg");
    // The last item, whatever the settings say about the Trash here.
    const last = page.getByRole("menuitem").last();
    await expect(last).toHaveText("Delete…");
    await expect(last).toBeInViewport();
    await last.click();

    const dialog = page.getByRole("alertdialog").or(page.getByRole("dialog"));
    await expect(dialog).toContainText("Delete “Astro_A0100.pkg” for good?");
    await expect(dialog).toContainText("on My NAS. A server has no Trash");
    await expect(dialog).toContainText("can't be brought back");
    expect(applied).toEqual([]);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(row).toBeVisible();
    expect(applied).toEqual([]);

    await openMenu(page, "Astro_A0100.pkg");
    await page.getByRole("menuitem").last().click();
    await dialog.getByRole("button", { name: "Delete for good" }).click();
    await expect(row).toHaveCount(0);
    expect(applied).toEqual([PKG.absolute_path]);
    await expect(page.getByTestId("game-copy")).toHaveCount(1);
  });
}

test("a server that refuses the delete is explained, and the copy stays", async ({ page }) => {
  await fakeEngine(page, true);
  await page.goto(`/games/${ID}`, { waitUntil: "domcontentloaded" });
  const row = await openMenu(page, "Astro.ffpfsc");
  await page.getByRole("menuitem").last().click();
  await page.getByRole("button", { name: "Delete for good" }).click();
  await expect(page.getByText("My NAS doesn't let PS5Upload change files in this folder.").first()).toBeVisible();
  await expect(row).toBeVisible();
});

test("the duplicates picker takes copies on a server, and says they go for good", async ({ page }) => {
  const applied = await fakeEngine(page);
  await page.goto(`/games/${ID}`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("game-choose-keep").click({ timeout: 30_000 });
  await expect(page.getByText("A copy on a server is deleted for good")).toBeVisible();
  await page.getByTestId("keep-copy-list").getByRole("radio").first().check();
  await expect(page.getByTestId("keep-copy-go")).toContainText("Delete the others, free 9");
  await page.getByTestId("keep-copy-go").click();
  await page.getByRole("button", { name: "Delete for good" }).click();
  await expect(page.getByTestId("game-copy")).toHaveCount(1);
  expect(applied).toEqual([IMAGE.absolute_path]);
});
