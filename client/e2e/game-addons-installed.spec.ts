import { expect, test, type Page } from "@playwright/test";

import { routeEngine, seedConsole } from "./fixtures/engine";

// The game page's Add-ons tab lists the add-ons the connected PS5 has installed for the game,
// by their own names, above the packages staged for it and the ones on this computer's drives.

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

async function fakeEngine(page: Page, artifacts: unknown[]) {
  await seedConsole(page);
  const missing = {
    path: "/games/Astro/DLC/skins.pkg",
    name: "skins.pkg",
    version: "01.000",
    content_id: cid("SKINPACK00000003"),
    title: "Skin Pack",
    size_bytes: 1_400_000,
    category: "ac",
  };
  await routeEngine(page, (path) => {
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
    if (path === `/api/games/${ID}`)
      return {
        title_id: ID,
        title: "Astro",
        platform: "PS5",
        cover: null,
        copies: [],
        consoles: [
          { host: "192.168.1.100", read_at: Math.floor(Date.now() / 1000), installed: true, version: "01.000", dlc_missing: [missing] },
        ],
      };
    if (path === "/api/ps5/readiness") return { ready: true, detail: "" };
    return undefined;
  });
}

test("the Add-ons tab lists the add-ons installed on the PS5 by name, and what can still be installed", async ({ page }) => {
  await fakeEngine(page, [dlc("SEASONPASS000001", "Season Pass"), dlc("ARENAMODE0000002", "Arena Mode")]);
  await page.goto(`/games/${ID}?tab=addons`, { waitUntil: "domcontentloaded" });

  const installed = page.getByTestId("game-installed-addons");
  await expect(installed).toContainText("Installed on this PS5", { timeout: 30_000 });
  await expect(installed.locator("li")).toHaveCount(2);
  await expect(installed.locator("li").first()).toContainText("Arena Mode");
  await expect(installed.locator("li").first()).toContainText("ARENAMODE0000002");
  await expect(installed.locator("li").nth(1)).toContainText("Season Pass");
  // The base game's package is not an add-on.
  await expect(installed).not.toContainText("ASTRO00000000000");
  // The add-on this computer has and the PS5 lacks is still offered below.
  await expect(page.getByTestId("game-drive-offers")).toContainText("Skin Pack");
});

test("the Add-ons tab says so when the PS5 has no add-ons for the game", async ({ page }) => {
  await fakeEngine(page, []);
  await page.goto(`/games/${ID}?tab=addons`, { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("game-installed-addons")).toContainText("No add-ons installed on this PS5.", {
    timeout: 30_000,
  });
});
