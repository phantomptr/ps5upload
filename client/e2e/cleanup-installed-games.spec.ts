import { expect, test, type Page } from "@playwright/test";
import { routeEngine, seedConsole } from "./fixtures/engine";

// Clean up lists the installed games by the room they take, each opening its page (removing parts of
// them: cleanup-remove-parts.spec.ts); here the helper can remove neither updates nor add-ons. A Make room
// plan that falls short lists the drive's other games the same way, never as something to tick.

const GIB = 1024 ** 3;
const TITLES = [
  { title_id: "PPSA00001", title_name: "Small game", origin: "pkg", source: "" },
  { title_id: "PPSA00002", title_name: "Big game", origin: "pkg", source: "" },
  { title_id: "PPSA00003", title_name: "Folder game", origin: "registered", source: "/data/homebrew/Folder" },
  { title_id: "PPSA00004", title_name: "On the M.2", origin: "pkg", source: "" },
];
const FILES: Record<string, { path: string; size: number }> = {
  PPSA00001: { path: "/user/app/PPSA00001/app.pkg", size: 5 * GIB },
  PPSA00002: { path: "/user/app/PPSA00002/app.pkg", size: 90 * GIB },
  PPSA00004: { path: "/mnt/ext0/user/app/PPSA00004/app.pkg", size: 200 * GIB },
};
const vol = (path: string, free: number) => ({
  path,
  fs_type: "ufs",
  total_bytes: 900 * GIB,
  free_bytes: free,
  allocatable_bytes: free,
  likely_fits_bytes: free,
  writable: true,
  is_placeholder: false,
});

async function open(page: Page, url: string, measure: "works" | "fails" = "works") {
  const posts: string[] = [];
  const FOLDER = "/data/homebrew/Folder";
  let measured = 0; // looks at the queue since Measure size
  await seedConsole(page);
  await routeEngine(page, (path, req) => {
    if (req.method() === "POST") posts.push(path);
    if (path === "/api/version") return { version: "14.0.0", caps: {} };
    if (path === "/api/ps5/status") return { command_count: 1, instance_id: 1, prior_instance: "clean", version: "14.0.0" };
    if (path === "/api/ps5/volumes") return { volumes: [vol("/data", GIB), vol("/mnt/ext0", 10 * GIB)] };
    if (path === "/api/ps5/apps/installed") return { titles: TITLES };
    if (path === "/api/pkg/installed") {
      const id = new URL(req.url()).searchParams.get("title_id") ?? "";
      const f = FILES[id];
      const more =
        id === "PPSA00002"
          ? [
              { kind: "patch", path: "/user/patch/PPSA00002/patch.pkg", size: 7 * GIB, fingerprint: "", content_id: "" },
              { kind: "dlc", path: "/user/addcont/PPSA00002/X/ac.pkg", size: 2 * GIB, fingerprint: "", content_id: "" },
            ]
          : [];
      return { artifacts: f ? [{ kind: "base", ...f, fingerprint: "", content_id: "" }, ...more] : [] };
    }
    if (path === "/api/ps5/saves/list")
      return { saves: [1, 2].map((u) => ({ title_id: "PPSA00002", user_id: u, path: `/user/home/${u}/savedata_prospero/PPSA00002`, size: GIB / 2, mtime: 1, kind: "ps5" })) };
    if (path === "/api/ps5/screenshots/list")
      return { items: [{ path: "/user/av_contents/photo/NPXS40087/PPSA00002/0ff/a.jxr", size: GIB / 4, mtime: 1 }] };
    if (path === "/api/ps5/videos/list")
      return { items: [{ path: "/user/av_contents/video/NPXS40087/PPSA00001/0ff/b.webm", size: 3 * GIB, mtime: 1 }] };
    if (path.startsWith("/api/ps5/folder-sizes")) {
      if (path.endsWith("/measure")) measured = 1;
      else if (path.endsWith("/queue")) measured++;
      const over = measured > 1;
      const queue = {
        rev: over ? 2 : 1, queued: [], paused: null, keep_fresh: false,
        running: measured && !over ? { addr: "", path: FOLDER, started_at_ms: 1, files: 1, bytes: 1 } : null,
      };
      if (path !== "/api/ps5/folder-sizes") return queue;
      const size = { bytes: 40 * GIB, files: 9, measured_at_ms: 1, source: "measured", stored: true, partial: false };
      return { dir: "/data/homebrew", self: null, children: over && measure === "works" ? { Folder: size } : {}, queue };
    }
    if (path === "/api/collection/settings") return { roots: ["/games"], refresh_secs: null, sweep_sidecars: false };
    if (path === "/api/collection/library")
      return {
        roots: ["/games"],
        generated_at: "2026-10-08T00:00:00Z",
        summary: { total_games: 0, total_locations: 0, total_size_bytes: 0, duplicates_count: 0, reclaimable_bytes: 0 },
        games: {},
      };
    if (path === "/api/ps5/cleanup/scan") return { scan_id: 7 };
    if (path === "/api/ps5/cleanup/scan/7")
      return {
        ok: true, scan_id: 7, state: "done", phase: "", age_ms: 0, appdb: true, can_remove_updates: true, install_running: false,
        found: 0, truncated: false, reserve_bytes: 0, free_bytes: GIB, total_bytes: 900 * GIB, items: [],
      };
    return undefined;
  });
  await page.goto(url, { waitUntil: "domcontentloaded" });
  return posts;
}

test("Clean up lists the installed games, largest first, and a game opens its page", async ({ page }) => {
  const posts = await open(page, "/cleanup");
  await page.getByTestId("cleanup-not-played").click({ timeout: 30_000 });
  const rows = page.getByTestId("installed-game");
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(0)).toContainText("On the M.2");
  await expect(rows.nth(1)).toContainText("Big game");
  // All it takes: 90 game, 7 update, 2 add-ons, two users' saves of 0.5, 0.25 of screenshots.
  await expect(rows.nth(1)).toContainText("100 GiB");
  await expect(rows.nth(1)).toContainText("Last played: unknown");
  // A folder nobody measured: not 0 B, and not measured behind the user's back.
  await expect(rows.nth(3)).toContainText("Folder game");
  await expect(rows.nth(3)).toContainText("Size not known");
  expect(posts.filter((p) => p.includes("measure") || p.includes("uninstall") || p.includes("apply"))).toEqual([]);
  await expect(page.getByTestId("installed-games").getByRole("checkbox", { checked: true })).toHaveCount(0);
  await rows.nth(1).click({ position: { x: 60, y: 20 } });
  await expect(page).toHaveURL(/\/games\/PPSA00002/);
});

test("a plan that falls short names the drive's other games, none ticked", async ({ page }) => {
  await open(page, `/cleanup?plan=1&need=${80 * GIB}&drive=%2Fdata`);
  await page.getByTestId("space-plan-make").click({ timeout: 30_000 });
  const others = page.getByTestId("space-plan-others");
  await expect(others).toContainText("You could also remove");
  const rows = others.getByTestId("installed-game");
  // This drive's only: not the M.2's, nor one whose place on it isn't known.
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("Big game");
  await expect(rows.nth(0)).toContainText("You have no copy to install again");
  await expect(others.getByRole("checkbox")).toHaveCount(0);
});

for (const [width, height] of [[1280, 900], [320, 640]]) {
  test(`each game says what it is made of, at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const posts = await open(page, "/cleanup");
    await page.getByTestId("cleanup-not-played").click({ timeout: 30_000 });
    const row = (name: string) => page.getByTestId("installed-game-row").filter({ hasText: name });
    const parts = row("Big game").locator("[data-part]");
    await expect(parts).toHaveText(["Game 90.0 GiB", "Update 7.00 GiB (remove it on the PS5, in Settings › Storage)", "Add-ons 2.00 GiB (remove it on the PS5, in Settings › Storage)", "Saves 1.00 GiB", "Screenshots 256 MiB"]);
    await expect(row("Small game").locator("[data-part]")).toHaveText(["Game 5.00 GiB", "Video clips 3.00 GiB"]);
    // Looking measures and removes nothing.
    expect(posts.filter((p) => /measure|uninstall|apply|delete/.test(p))).toEqual([]);
    await expect(page.getByTestId("installed-games").getByRole("checkbox", { checked: true })).toHaveCount(0);

    const folder = row("Folder game");
    await expect(folder.locator('[data-part="game"]')).toHaveText("Game Size not known");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    // The name is whole on a phone too, not "Big g…".
    expect(await row("Big game").getByText("Big game").evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
    await page.getByTestId("installed-games").scrollIntoViewIfNeeded();
    await page.screenshot({ path: `../output/playwright/cleanup-parts-${width}.png` });
    await folder.getByRole("button", { name: "Measure size: Folder game" }).click();
    await expect(folder.getByText("Measuring…")).toBeVisible();
    await expect(folder.locator('[data-part="game"]')).toHaveText("Game 40.0 GiB");
    await expect(folder.getByRole("button")).toHaveCount(0);
  });
}

test("a folder that can't be measured says so, and can be tried again", async ({ page }) => {
  await open(page, "/cleanup", "fails");
  await page.getByTestId("cleanup-not-played").click({ timeout: 30_000 });
  const measure = page.getByTestId("measure-game");
  await measure.click();
  await expect(page.getByTestId("installed-games").getByRole("alert")).toHaveText("Could not measure the folder size");
  await expect(measure).toBeVisible();
});
