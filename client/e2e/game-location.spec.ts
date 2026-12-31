import { expect, test, type Page } from "@playwright/test";
import { routeEngine, seedConsole } from "./fixtures/engine";

// A game's page says where the game is stored (#1445): the drive and the path of its package and of
// its folder, each with Copy path and Show in Files. The engine is stood in for.

const ID = "PPSA00002";
const PKG = `/mnt/ext1/user/app/${ID}/app.pkg`;
const FOLDER = "/mnt/usb0/homebrew/A game with a very long folder name that goes on and on [PPSA00002] v01.004";

async function open(page: Page, { pkg, folder }: { pkg: boolean; folder: boolean }) {
  const stats: string[] = [];
  await seedConsole(page);
  await routeEngine(page, (path, req) => {
    const at = req.method() === "POST" ? String((req.postDataJSON() as { path?: string } | null)?.path ?? "") : "";
    switch (path) {
      case "/api/version":
        return { version: "14.0.21", caps: {} };
      case "/api/ps5/status":
        return { command_count: 1, instance_id: 1, prior_instance: "clean", version: "14.0.21" };
      case "/api/ps5/apps/installed":
        return {
          titles: [
            { title_id: ID, title_name: "Two places", origin: folder ? "registered" : "pkg", source: folder ? FOLDER : "" },
          ],
        };
      case "/api/ps5/volumes":
        return {
          volumes: [
            { path: "/data", fs_type: "nullfs", writable: true, is_placeholder: false },
            { path: "/mnt/ext1", fs_type: "ufs", writable: true, is_placeholder: false, drive_name: "Games SSD" },
            { path: "/mnt/usb0", fs_type: "exfatfs", writable: true, is_placeholder: false },
          ],
        };
      case "/api/ps5/list-dir":
        return { entries: [], truncated: false };
      case "/api/ps5/process/list":
        return { ok: true, truncated: false, processes: [] };
      case `/api/games/${ID}`:
        return { title_id: ID, title: "Two places", platform: "PS5", cover: null, copies: [], consoles: [] };
      case "/api/ps5/smp/status":
        return { running: false, errors: [], kraken: { running: false, api: false, version: "", folders: [], games: [], title_ids: [] } };
      case "/api/ps5/fs/stat":
        stats.push(at);
        return pkg && at === PKG ? { exists: true, kind: "file", size: 5, mtime: 1, mode: 0o644, dev: 1 } : { exists: false };
      default:
        return undefined;
    }
  });
  await page.goto(`/games/${ID}`, { waitUntil: "domcontentloaded" });
  return { stats, where: page.getByTestId("game-locations") };
}

test("a game with a package and a folder shows both places, and opens one in Files", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { stats, where } = await open(page, { pkg: true, folder: true });
  const rows = where.getByRole("listitem");
  await expect(rows).toHaveCount(2, { timeout: 30_000 });
  await expect(rows.nth(0)).toContainText("Games SSD · M.2 drive · Package");
  await expect(rows.nth(0)).toContainText(PKG);
  await expect(rows.nth(1)).toContainText("USB drive (/mnt/usb0) · Folder");
  await expect(rows.nth(1)).toContainText(FOLDER);
  // Nothing is pushed off a phone's screen by a long path.
  for (const b of await where.getByRole("button").all()) {
    const box = (await b.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(390);
  }
  // Two questions look for the package, and share the answer: no more asks than for the staged
  // folder, which only one of them reads (the dev server runs each effect twice).
  const asked = (path: string) => stats.filter((p) => p === path).length;
  await expect.poll(() => asked(`/user/app/${ID}/sce_sys`)).toBeGreaterThan(0);
  expect(asked(PKG)).toBe(asked(`/user/app/${ID}/sce_sys`));

  await rows.nth(0).getByRole("button", { name: "Show in Files" }).click();
  await expect(page).toHaveURL(/\/files/);
});

test("Copy path copies the whole path", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const { where } = await open(page, { pkg: false, folder: true });
  await where.getByRole("button", { name: "Copy path" }).click({ timeout: 30_000 });
  await expect(page.getByText("Path copied")).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(FOLDER);
});

test("a package that is on no drive the PS5 answers for: the page says it doesn't know", async ({ page }) => {
  const { where } = await open(page, { pkg: false, folder: false });
  await expect(where).toContainText("couldn't find out where the installed game is stored", { timeout: 30_000 });
  await expect(where.getByRole("listitem")).toHaveCount(0);
});
