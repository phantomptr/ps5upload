import { expect, test, type Page } from "@playwright/test";

import { routeEngine, seedConsole } from "./fixtures/engine";

// The game page's Add-ons tab lists the add-ons the connected PS5 has installed for the game,
// by their own names, and below them the add-ons only a package file has. A file found on the
// PS5's USB drive, in the package library and on this computer is one row, not three.

const ID = "PPSA01234";
const cid = (label: string) => `UP0000-${ID}_00-${label}`;
const dlc = (label: string, title: string) => ({
  kind: "dlc",
  path: `/user/addcont/${ID}/${label}/ac.pkg`,
  size: 1_376_256,
  fingerprint: "",
  content_id: cid(label),
  title,
});
const copy = (label: string, title: string) => ({
  root: "/games",
  container: "",
  name: `${cid(label)}.pkg`,
  type: "pkg",
  path: `Astro/DLC/${cid(label)}.pkg`,
  absolute_path: `/games/Astro/DLC/${cid(label)}.pkg`,
  size_bytes: 1_400_000,
  added_ts: 0,
  pkg: { title_id: ID, content_id: cid(label), kind: "dlc", version: "01.000", title, complete: true },
});
const usb = (label: string) => ({
  path: `/mnt/usb1/homebrew/DLC/${cid(label)}.pkg`,
  drive: "/mnt/usb1",
  name: `${cid(label)}.pkg`,
  size: 1_400_000,
  content_id: "",
  title_id: ID,
  platform: "ps5",
});

async function fakeEngine(
  page: Page,
  artifacts: unknown[],
  dlcMissing: unknown[] = [],
  uninstall: { available: boolean; posts?: unknown[] } = { available: false },
) {
  await seedConsole(page);
  await routeEngine(page, (path, req) => {
    if (path === "/api/ps5/addon/uninstall") {
      if (req.method() === "GET") return { available: uninstall.available };
      uninstall.posts?.push(req.postDataJSON());
      return { ok: true, path: `/user/addcont/${ID}/ARENAMODE0000002` };
    }
    if (path === "/api/ps5/status")
      return { command_count: 1, instance_id: 1, prior_instance: "clean", ps5_kernel: "r1/releases/12.60", ucred_elevated: true, version: "13.1.13" };
    if (path === "/api/pkg/installed")
      return {
        title_id: ID,
        artifacts: [
          { kind: "base", path: `/user/app/${ID}/app.pkg`, size: 1, fingerprint: "", content_id: cid("ASTRO00000000000"), title: "Astro" },
          ...artifacts,
        ],
      };
    if (path === "/api/ps5/pkg/scan-external")
      return { packages: [usb("SEASONPASS000001"), usb("SKINPACK00000003")] };
    if (path === "/api/ps5/pkg/metadata") {
      const p = new URL(req.url()).searchParams.get("path") ?? "";
      const label = /-([A-Z0-9]{16})\.pkg$/.exec(p)?.[1] ?? "";
      return { content_id: cid(label), title: "", title_id: ID, category: "ac", app_ver: "01.000", platform: "ps5" };
    }
    if (path === `/api/games/${ID}`)
      return {
        title_id: ID,
        title: "Astro",
        platform: "PS5",
        cover: null,
        copies: [copy("SEASONPASS000001", "Season Pass"), copy("SKINPACK00000003", "Skin Pack")],
        consoles: [{ host: "192.168.1.100", read_at: Math.floor(Date.now() / 1000), installed: true, version: "01.000", dlc_missing: dlcMissing }],
      };
    if (path === "/api/ps5/appinfo")
      return { ok: true, title_id: ID, rows: [{ key: "CONTENT_ID", val: cid("ASTRO00000000000") }, { key: "CONTENT_VERSION", val: "01.000.000" }] };
    if (path === "/api/ps5/readiness") return { ready: true, detail: "" };
    return undefined;
  });
}

test("the Add-ons tab lists the installed add-ons by name, and one row per add-on still to install", async ({ page }) => {
  await fakeEngine(page, [dlc("SEASONPASS000001", "Season Pass"), dlc("ARENAMODE0000002", "Arena Mode")]);
  await page.goto(`/games/${ID}?tab=addons`, { waitUntil: "domcontentloaded" });

  const installed = page.getByTestId("game-installed-addon");
  await expect(page.getByTestId("game-installed-addons")).toContainText("Installed on this PS5", { timeout: 30_000 });
  await expect(installed).toHaveCount(2);
  await expect(installed.first()).toContainText("Arena Mode");
  await expect(installed.first()).toContainText("ARENAMODE0000002");
  // Installed and found on the USB drive and on this computer: one row that names both.
  await expect(installed.nth(1)).toContainText("Season Pass");
  await expect(installed.nth(1)).toContainText("package on: PS5 drive, this computer");
  // The base game's package is not an add-on.
  await expect(page.getByTestId("game-installed-addons")).not.toContainText("ASTRO00000000000");

  // On the USB drive and on this computer, not on the PS5: one row with Install.
  const missing = page.getByTestId("game-missing-addon");
  await expect(missing).toHaveCount(1);
  await expect(missing).toContainText("Skin Pack");
  await expect(missing.getByRole("button", { name: "Install", exact: true })).toBeVisible();
});

test("an installed add-on is deleted from the PS5 through its menu, after a confirmation", async ({ page }) => {
  const posts: unknown[] = [];
  await fakeEngine(page, [dlc("SEASONPASS000001", "Season Pass"), dlc("ARENAMODE0000002", "Arena Mode")], [], {
    available: true,
    posts,
  });
  await page.goto(`/games/${ID}?tab=addons`, { waitUntil: "domcontentloaded" });

  const installed = page.getByTestId("game-installed-addon");
  await expect(installed).toHaveCount(2, { timeout: 30_000 });
  const arena = installed.filter({ hasText: "Arena Mode" });
  await arena.getByRole("button", { name: "More install options" }).click();
  await page.getByTestId("game-addon-uninstall").click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("Delete Arena Mode from the PS5?");
  await dialog.getByRole("button", { name: "Delete from PS5" }).click();

  await expect(installed).toHaveCount(1);
  await expect(installed).toContainText("Season Pass");
  expect(posts).toEqual([{ addr: expect.any(String), title_id: ID, label: "ARENAMODE0000002" }]);
});

test("an older helper that cannot delete add-ons offers no Delete", async ({ page }) => {
  await fakeEngine(page, [dlc("SEASONPASS000001", "Season Pass")]);
  await page.goto(`/games/${ID}?tab=addons`, { waitUntil: "domcontentloaded" });
  const installed = page.getByTestId("game-installed-addon");
  await expect(installed).toHaveCount(1, { timeout: 30_000 });
  await installed.getByRole("button", { name: "More install options" }).click();
  await expect(page.getByTestId("game-addon-uninstall")).toHaveCount(0);
});

test("the Add-ons tab says so when the PS5 has no add-ons for the game", async ({ page }) => {
  await fakeEngine(page, []);
  await page.goto(`/games/${ID}?tab=addons`, { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("game-installed-addons")).toContainText("No add-ons installed on this PS5.", {
    timeout: 30_000,
  });
  await expect(page.getByTestId("game-missing-addon")).toHaveCount(2);
});

test("Overview marks a package copy the PS5 already has, and keeps Install on the one it lacks", async ({ page }) => {
  const skin = copy("SKINPACK00000003", "Skin Pack");
  await fakeEngine(page, [dlc("SEASONPASS000001", "Season Pass")], [
    { path: skin.absolute_path, name: skin.name, version: "01.000", content_id: cid("SKINPACK00000003"), title: "Skin Pack", size_bytes: skin.size_bytes, category: "ac" },
  ]);
  await page.goto(`/games/${ID}`, { waitUntil: "domcontentloaded" });
  const rows = page.getByTestId("game-copy");
  await expect(rows).toHaveCount(2, { timeout: 30_000 });
  const season = rows.filter({ hasText: "Season Pass" });
  await expect(season).toContainText("Installed");
  await expect(season.getByRole("button", { name: "Install", exact: true })).toHaveCount(0);
  const skinRow = rows.filter({ hasText: "Skin Pack" });
  await expect(skinRow).not.toContainText("Installed");
  await expect(skinRow.getByRole("button", { name: "Install", exact: true })).toBeVisible();
});

test("Install from USB marks the packages the PS5 already has", async ({ page }) => {
  await fakeEngine(page, [dlc("SEASONPASS000001", "Season Pass")]);
  await page.goto("/send", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "On the PS5 or USB" }).click({ timeout: 30_000 });
  const season = page.locator("li").filter({ hasText: `${cid("SEASONPASS000001")}.pkg` });
  const skin = page.locator("li").filter({ hasText: `${cid("SKINPACK00000003")}.pkg` });
  await expect(season).toContainText("Installed", { timeout: 30_000 });
  await expect(season.getByRole("button", { name: "Reinstall" })).toBeVisible();
  await expect(skin.getByRole("button", { name: "Install", exact: true })).toBeVisible();
  await expect(skin).not.toContainText("Installed");
});
