import { expect, test, type Page } from "@playwright/test";
import { routeEngine, seedConsole } from "./fixtures/engine";

// Clean up lists the installed games by the room they take, each opening its page; a Make room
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

async function open(page: Page, url: string) {
  const posts: string[] = [];
  await seedConsole(page);
  await routeEngine(page, (path, req) => {
    if (req.method() === "POST") posts.push(path);
    if (path === "/api/version") return { version: "14.0.0", caps: {} };
    if (path === "/api/ps5/status") return { command_count: 1, instance_id: 1, prior_instance: "clean", version: "14.0.0" };
    if (path === "/api/ps5/volumes") return { volumes: [vol("/data", GIB), vol("/mnt/ext0", 10 * GIB)] };
    if (path === "/api/ps5/apps/installed") return { titles: TITLES };
    if (path === "/api/pkg/installed") {
      const f = FILES[new URL(req.url()).searchParams.get("title_id") ?? ""];
      return { artifacts: f ? [{ kind: "base", ...f, fingerprint: "", content_id: "" }] : [] };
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
  await expect(rows.nth(1)).toContainText("90.0 GiB");
  await expect(rows.nth(1)).toContainText("Last played: unknown");
  // A folder nobody measured: not 0 B, and not measured behind the user's back.
  await expect(rows.nth(3)).toContainText("Folder game");
  await expect(rows.nth(3)).toContainText("Size not known");
  expect(posts.filter((p) => p.includes("measure") || p.includes("uninstall") || p.includes("apply"))).toEqual([]);
  await expect(page.getByTestId("installed-games").getByRole("checkbox")).toHaveCount(0);
  await rows.nth(1).click();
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
