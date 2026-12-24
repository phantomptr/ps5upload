import { expect, test, type Page } from "@playwright/test";
import { routeEngine } from "./fixtures/engine";

// A game page's Saves tab shows this game's backups with the PS5 off, and with it on but the save
// gone, and always has the way to Save Data.

const T = "PPSA01234";
const ANN = 0x10000000;
const backup = {
  file: `${T}_user10000000_2026-12-01_101500.zip`,
  title_id: T,
  user_id: ANN,
  stamp: "2026-12-01_101500",
  size: 5_000_000,
};

async function open(page: Page, up: boolean, saves: unknown[]) {
  await page.addInitScript(() => window.localStorage.setItem("ps5upload.host", "192.168.1.100"));
  await routeEngine(page, (path) => {
    if (path === "/api/version") return { version: "14.0.0", caps: {} };
    if (path === "/api/ps5/status") return { command_count: 1, instance_id: 1, prior_instance: "clean", version: "14.0.0" };
    if (path === `/api/games/${T}`)
      return { title_id: T, title: "Astro", platform: "PS5", cover: null, copies: [], consoles: [] };
    if (path === "/api/ps5/saves/list") return { saves };
    if (path === "/api/profile/info") return { ok: true, uid: ANN, username: "Ann", users: [{ uid: ANN, username: "Ann" }], slots: [] };
    if (path === "/api/save-backup/list") return { backups: [backup] };
    if (path === "/api/save-backup/server/list") return { backups: [] };
    if (path === "/api/save-backup")
      return {
        settings: { enabled: false, dir: "/backups", keep: 5, hosts: [], skipped_hosts: [] },
        status: { running: false, last_at: 0, backed_up: 0, failed: 0, last_error: null },
      };
    if (path === "/api/save-backup/server")
      return { settings: { mode: "off", target: "", every_hours: 24, keep: 5, hosts: [], users: [] }, status: {}, next_at: null };
    return {};
  });
  if (!up)
    await page.route(
      (u) => u.pathname === "/api/ps5/status",
      (route) => route.fulfill({ status: 502, contentType: "application/json", body: '{"error":"off"}' }),
    );
  await page.goto(`/games/${T}?tab=saves`, { waitUntil: "domcontentloaded" });
}

test("with the PS5 off the backups show, with nothing to restore onto", async ({ page }) => {
  await open(page, false, []);
  const list = page.getByTestId("game-backup-versions");
  await expect(list).toContainText("Connect the PS5 to restore one", { timeout: 30_000 });
  await expect(list).toContainText("4.77 MiB");
  await expect(list.getByRole("button", { name: "Restore to…" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Back up / restore in Saves" })).toBeVisible();
});

test("with the save gone its backups can be restored", async ({ page }) => {
  await open(page, true, []);
  const list = page.getByTestId("game-backup-versions");
  await expect(list).toContainText("no save of this game, but there are backups", { timeout: 30_000 });
  await expect(list).toContainText("Ann");
  await expect(list.getByRole("button", { name: "Restore to…" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Back up / restore in Saves" })).toBeVisible();
});

test("a save names its user, not a number or a path", async ({ page }) => {
  const path = `/user/home/10000000/savedata_prospero/${T}`;
  await open(page, true, [{ title_id: T, user_id: ANN, path, size: 8192, mtime: 1761700000, kind: "ps5" }]);
  await expect(page.getByText("Ann", { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(path)).toHaveCount(0);
  await expect(page.getByText("Automatic backups (1)")).toBeVisible();
});
