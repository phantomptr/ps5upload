import { expect, test, type Page } from "@playwright/test";
import { routeEngine, seedConsole } from "./fixtures/engine";

// Clean up's list of games: parts of them ticked and removed, each through the engine call its own
// screen uses, each with its own result. The engine is stood in for.

const GIB = 1024 ** 3;
const shot = (title: string, n: number) => ({ path: `/user/av_contents/photo/NPXS40087/${title}/0ff/${n}.jxr`, size: GIB / 4, mtime: 1 });

interface World {
  running?: string[];
  why?: string[];
  /** Deleting this path fails, until it is taken out. */
  stuck?: string;
  addonRefused?: boolean;
  /** The first uninstall takes the title off the list and leaves its package. */
  packageStays?: boolean;
  /** The uninstall takes the title off the list and leaves its folder. */
  folderStays?: boolean;
}

async function open(page: Page, world: World = {}) {
  const posts: { path: string; body: Record<string, unknown> }[] = [];
  let free = 100 * GIB;
  let update = true;
  let addon = true;
  let base = true;
  const installed = new Set(["PPSA00001", "PPSA00002"]);
  let shots = [shot("PPSA00001", 1), shot("PPSA00001", 2), shot("PPSA00009", 1)];
  await seedConsole(page);
  await routeEngine(page, (path, req) => {
    const body = req.method() === "POST" ? ((req.postDataJSON() ?? {}) as Record<string, unknown>) : {};
    if (req.method() === "POST") posts.push({ path, body });
    const q = new URL(req.url()).searchParams;
    switch (path) {
      case "/api/version":
        return { version: "14.0.21", caps: {} };
      case "/api/ps5/status":
        return { command_count: 1, instance_id: 1, prior_instance: "clean", version: "14.0.21" };
      case "/api/at-work":
        return { busy: !!world.why?.length, why: world.why ?? [] };
      case "/api/ps5/volumes":
        return { volumes: [{ path: "/data", fs_type: "ufs", total_bytes: 900 * GIB, free_bytes: free, writable: true, is_placeholder: false }] };
      case "/api/ps5/apps/installed":
        return {
          titles: [
            { title_id: "PPSA00001", title_name: "Big game", origin: "pkg", source: "" },
            { title_id: "PPSA00002", title_name: "Folder game", origin: "registered", source: "/data/homebrew/Folder" },
          ].filter((t) => installed.has(t.title_id)),
        };
      case "/api/pkg/installed":
        return {
          artifacts:
            q.get("title_id") !== "PPSA00001"
              ? []
              : [
                  ...(base ? [{ kind: "base", path: "/user/app/PPSA00001/app.pkg", size: 90 * GIB, fingerprint: "", content_id: "" }] : []),
                  ...(update ? [{ kind: "patch", path: "/user/patch/PPSA00001/patch.pkg", size: 7 * GIB, fingerprint: "", content_id: "" }] : []),
                  ...(addon ? [{ kind: "dlc", path: "/user/addcont/PPSA00001/PACK/ac.pkg", size: 2 * GIB, fingerprint: "", content_id: "UP0-PPSA00001_00-PACK", title: "Extra levels" }] : []),
                ],
        };
      case "/api/ps5/folder-sizes":
        return {
          dir: "/data/homebrew", self: null, queue: { rev: 1, running: null, queued: [], paused: null, keep_fresh: false },
          children: { Folder: { bytes: 40 * GIB, files: 9, measured_at_ms: 1, source: "measured", stored: true, partial: false } },
        };
      case "/api/ps5/saves/list":
        return {
          saves: ["PPSA00001", "PPSA00009"].map((id) => ({ title_id: id, user_id: 1, path: `/user/home/1/savedata_prospero/${id}`, size: GIB, mtime: 1, kind: "ps5" })),
        };
      case "/api/ps5/screenshots/list":
        return { items: shots };
      case "/api/ps5/videos/list":
        return { items: [] };
      case "/api/ps5/smp/status":
        return { running: false, errors: [], kraken: { running: false, api: false, version: "", folders: [], games: [], title_ids: [] } };
      case "/api/ps5/process/list":
        return { ok: true, processes: (world.running ?? []).map((t, i) => ({ pid: 50 + i, name: "eboot.bin", kind: "app", title_id: t, app_id: 9 })) };
      case "/api/ps5/app/uninstall-source":
        return { offer: true, kind: "folder", path: "/data/homebrew/Folder", bytes: 40 * GIB };
      case "/api/ps5/addon/uninstall":
        if (req.method() === "GET") return { available: true };
        if (world.addonRefused) return { ok: false, reason: "refused", rc: "0x80B21B02" };
        addon = false;
        free += 2 * GIB;
        return { ok: true };
      case "/api/ps5/app/unregister":
        installed.delete(String(body.title_id));
        // The title leaves the PS5's list, its package stays (#1416): the next one removes it.
        if (world.packageStays) {
          world.packageStays = false;
          return { ok: true, still_present: true };
        }
        // The PS5 had not finished: the engine leaves the folder where it is.
        if (world.folderStays) return { ok: true, still_present: true, source_deleted: false, source_error: "uninstall_not_finished" };
        base = base && body.title_id !== "PPSA00001";
        free += (body.delete_source ? 40 : 90) * GIB;
        return { ok: true, still_present: false, ...(body.delete_source ? { source_deleted: true } : {}) };
      case "/api/ps5/fs/delete": {
        const p = String(body.path);
        if (p === world.stuck) throw new Error("stuck");
        if (shots.some((s) => s.path === p)) free += GIB / 4;
        shots = shots.filter((s) => s.path !== p);
        return { ok: true };
      }
      case "/api/ps5/fs/stat":
        return body.path === "/data/homebrew/Folder" ? { kind: "dir", size: 0, mtime: 1, mode: 0o755, dev: 1 } : { exists: false };
      case "/api/ps5/cleanup/scan":
        return { scan_id: 7 };
      case "/api/ps5/cleanup/scan/7":
        return {
          ok: true, scan_id: 7, state: "done", phase: "", age_ms: 0, appdb: true, can_remove_updates: true, install_running: false,
          found: 1, truncated: false, reserve_bytes: 0, free_bytes: free, total_bytes: 900 * GIB,
          items: update
            ? [{ id: 3, cat: "A", path: "/user/patch/PPSA00001", title_id: "PPSA00001", name: "Big game", drive: "internal", state: "update_installed", bytes: 7 * GIB, alloc_bytes: 7 * GIB, files: 1, is_dir: true, mtime: 1, default: false, action: "sony" }]
            : [],
        };
      case "/api/ps5/cleanup/scan/7/apply":
        update = false;
        free += 7 * GIB;
        return { apply_id: 5 };
      case "/api/ps5/cleanup/apply/5":
        return { ok: true, apply_id: 5, scan_id: 7, state: "done", current: 0, phase: "", total: 1, done: [3], skipped: [], failed: [], freed_bytes: 7 * GIB };
      case "/api/ps5/cleanup/apply/0":
        return { ok: true, apply_id: 0, scan_id: 0, state: "done", current: 0, phase: "", total: 0, done: [], skipped: [], failed: [], freed_bytes: 0 };
      default:
        return undefined;
    }
  });
  // A delete that fails as the engine says it: over the general answers above.
  await page.route(
    (u) => u.pathname === "/api/ps5/fs/delete",
    async (route) => {
      const p = (route.request().postDataJSON() as { path: string }).path;
      if (p !== world.stuck) return route.fallback();
      posts.push({ path: "/api/ps5/fs/delete", body: { path: p } });
      return route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: "fs_delete_failed" }) });
    },
  );
  await page.goto("/cleanup", { waitUntil: "domcontentloaded" });
  await page.getByTestId("cleanup-not-played").click({ timeout: 30_000 });
  await expect(tickBox(page, "Big game: Update")).toBeVisible({ timeout: 30_000 });
  const removals = () => posts.filter((p) => /unregister|fs\/delete|addon\/uninstall|\/apply$/.test(p.path));
  return { removals };
}

const tickBox = (page: Page, name: string) => page.getByTestId("installed-games").getByRole("checkbox", { name });
const results = (page: Page) => page.getByTestId("part-result");
const confirm = async (page: Page) => {
  await page.getByTestId("parts-remove").click();
  const ask = page.getByRole("alertdialog");
  await expect(ask).toBeVisible();
  return ask;
};

for (const [width, height] of [[1280, 900], [320, 640]]) {
  test(`parts are ticked, asked about and removed one by one, at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const { removals } = await open(page);
    const list = page.getByTestId("installed-games");
    // Nothing ticked beforehand; a save has no box and the list says where it can go.
    await expect(list.getByRole("checkbox", { checked: true })).toHaveCount(0);
    await expect(page.getByTestId("parts-selected")).toHaveText("Nothing selected");
    await expect(list.getByRole("checkbox", { name: /Saves/ })).toHaveCount(0);
    await expect(page.getByTestId("saves-where")).toContainText("Settings › Saved Data");

    await tickBox(page, "Big game: Update").check();
    await tickBox(page, "Big game: Add-ons").check();
    await tickBox(page, "Big game: Game").check();
    await expect(page.getByTestId("parts-selected")).toHaveText("Selected 3: 99.0 GiB");
    // Its saves and captures stay unless ticked; the screenshots were not ticked with the game.
    await expect(page.getByTestId("parts-stay")).toContainText("saves stay on the PS5");
    await expect(tickBox(page, "Big game: Screenshots")).not.toBeChecked();
    await page.getByTestId("parts-selected").scrollIntoViewIfNeeded();
    await page.screenshot({ path: `../output/playwright/parts-ticked-${width}.png` });

    const ask = await confirm(page);
    await expect(ask.getByTestId("confirm-details").locator("li")).toHaveText([
      "Big game · Game: 90.0 GiB", "Big game · Update: 7.00 GiB", "Big game · Add-ons: 2.00 GiB",
    ]);
    await expect(ask).toContainText("saves stay on the PS5");
    await page.screenshot({ path: `../output/playwright/parts-ask-${width}.png` });
    // Cancel removes nothing.
    await ask.getByRole("button", { name: "Cancel" }).click();
    expect(removals()).toEqual([]);

    await (await confirm(page)).getByRole("button", { name: "Remove 99.0 GiB" }).click();
    await expect(results(page)).toHaveCount(3);
    for (let i = 0; i < 3; i++) await expect(results(page).nth(i)).toHaveAttribute("data-state", "done");
    await expect(page.getByTestId("parts-free")).toContainText("100 GiB → 199 GiB");
    expect(removals().map((p) => p.path)).toEqual([
      "/api/ps5/cleanup/scan/7/apply", "/api/ps5/addon/uninstall", "/api/ps5/app/unregister",
    ]);
    // The game left the list; what stayed of it is listed below, not as junk.
    await expect(page.getByTestId("not-installed-row")).toHaveCount(2);
    await expect(page.getByTestId("not-installed-row").first()).toContainText("Big game");
    await expect(page.getByTestId("installed-games")).not.toContainText(/junk|leftover/i);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await page.getByTestId("parts-results").scrollIntoViewIfNeeded();
    await page.screenshot({ path: `../output/playwright/parts-done-${width}.png` });
  });
}

test("a folder game: the folder that goes is named, and deleted by its uninstall", async ({ page }) => {
  const { removals } = await open(page);
  await tickBox(page, "Folder game: Game").check();
  const ask = await confirm(page);
  await expect(ask.getByTestId("confirm-details")).toContainText("/data/homebrew/Folder");
  await ask.getByRole("button", { name: "Remove 40.0 GiB" }).click();
  await expect(results(page)).toHaveAttribute("data-state", "done");
  expect(removals().map((p) => p.body)).toEqual([expect.objectContaining({ title_id: "PPSA00002", delete_source: "/data/homebrew/Folder" })]);
});

test("one part that fails says why, the others go on, and Try again does what is left", async ({ page }) => {
  const world: World = { stuck: shot("PPSA00001", 2).path, addonRefused: true };
  const { removals } = await open(page, world);
  await tickBox(page, "Big game: Add-ons").check();
  await tickBox(page, "Big game: Screenshots").check();
  await tickBox(page, "Big game: Update").check();
  await (await confirm(page)).getByRole("button", { name: /^Remove/ }).click();
  const of = (part: string) => results(page).filter({ hasText: part });
  await expect(of("· Update")).toHaveAttribute("data-state", "done");
  await expect(of("· Add-ons")).toContainText("Not removed: Couldn't delete Extra levels from the PS5: refused (0x80B21B02)");
  await expect(of("· Screenshots")).toContainText("Not removed: 1 of 2 files are still there");
  await page.screenshot({ path: "../output/playwright/parts-failed.png" });
  const before = removals().length;
  world.stuck = undefined;
  await of("· Screenshots").getByRole("button", { name: "Try again" }).click();
  await expect(of("· Screenshots")).toHaveAttribute("data-state", "done");
  // Only the one that was left (and its thumbnail), nothing else again.
  expect(removals().slice(before).map((p) => p.body.path)).toEqual([shot("PPSA00001", 2).path, expect.stringContaining("/thumbnails/")]);
  await expect(of("· Add-ons")).toHaveAttribute("data-state", "failed");
});

test("a game gone from the list with its package still there is not called done: Try again uninstalls again", async ({ page }) => {
  const world: World = { packageStays: true };
  const { removals } = await open(page, world);
  await tickBox(page, "Big game: Game").check();
  // Its update and add-ons are not ticked: the question says that they go along.
  await expect(page.getByTestId("parts-takes")).toContainText("also removes its update");
  const ask = await confirm(page);
  await expect(ask).toContainText("also removes its update");
  await ask.getByRole("button", { name: /^Remove/ }).click();
  await expect(results(page)).toContainText("the game is still there");
  expect(removals()).toHaveLength(1);
  // The game is out of the list now; its package is not.
  await results(page).getByRole("button", { name: "Try again" }).click();
  await expect(results(page)).toHaveAttribute("data-state", "done");
  expect(removals().map((p) => p.path)).toEqual(["/api/ps5/app/unregister", "/api/ps5/app/unregister"]);
});

test("a folder game gone from the list with its folder still there is not called done", async ({ page }) => {
  const { removals } = await open(page, { folderStays: true });
  await tickBox(page, "Folder game: Game").check();
  await (await confirm(page)).getByRole("button", { name: /^Remove/ }).click();
  await expect(results(page)).toContainText("the game is still there");
  await results(page).getByRole("button", { name: "Try again" }).click();
  // The title left the list; the folder the question named did not.
  await expect(results(page)).toContainText("/data/homebrew/Folder is still there");
  await expect(results(page)).toHaveAttribute("data-state", "failed");
  await expect(results(page).getByRole("button", { name: "Show in Files" })).toBeVisible();
  expect(removals()).toHaveLength(1);
});

test("nothing of a running game is touched, nor anything while an install or backup runs", async ({ page }) => {
  const world: World = { running: ["PPSA00001"] };
  const { removals } = await open(page, world);
  await tickBox(page, "Big game: Game").check();
  await tickBox(page, "Big game: Update").check();
  await (await confirm(page)).getByRole("button", { name: /^Remove/ }).click();
  await expect(results(page).nth(0)).toContainText("Not removed: the game is running");
  await expect(results(page).nth(1)).toContainText("Not removed: the game is running");
  expect(removals()).toEqual([]);
  world.running = [];
  world.why = ["backup"];
  await results(page).nth(0).getByRole("button", { name: "Try again" }).click();
  await expect(results(page).nth(0)).toContainText("Try again when it is done");
  expect(removals()).toEqual([]);
});

test("saves and captures of a game that isn't installed: captures can go, the save only on the PS5", async ({ page }) => {
  const { removals } = await open(page);
  const row = page.getByTestId("not-installed-row");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("PPSA00009");
  await expect(page.getByTestId("not-installed")).toContainText("Keep them if you may play the game again.");
  await expect(row.getByRole("checkbox")).toHaveCount(1);
  await tickBox(page, "PPSA00009: Screenshots").check();
  await (await confirm(page)).getByRole("button", { name: /^Remove/ }).click();
  await expect(results(page)).toHaveAttribute("data-state", "done");
  expect(removals().map((p) => p.body.path)[0]).toBe(shot("PPSA00009", 1).path);
  expect(removals().some((p) => String(p.body.path).includes("savedata"))).toBe(false);
  await expect(row.locator('[data-part="saves"]')).toBeVisible();
});
