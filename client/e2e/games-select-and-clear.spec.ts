import { expect, test, type Page } from "@playwright/test";
import { routeEngine } from "./fixtures/engine";

// Games: the selection bar offers only what the picked games allow, with its count, and a grid a
// filter or search emptied says so and clears it with one press.

const copy = (type: string) => ({
  root: "/games",
  container: "",
  name: "PPSA00001",
  type,
  path: `PPSA00001-${type}`,
  absolute_path: `/games/PPSA00001-${type}`,
  size_bytes: 10,
  added_ts: 0,
});
const HERE = {
  game_id: "PPSA00001",
  title: "Kept here",
  platform: "PS5",
  sources: ["/games"],
  locations: [copy("folder"), copy("mount.exfat")],
  total_size_bytes: 20,
  copies: 2,
  is_duplicate: true,
  added_ts: 0,
};

async function open(page: Page) {
  const state = { up: true };
  await page.addInitScript(() => window.localStorage.setItem("ps5upload.host", "192.168.1.100"));
  await routeEngine(page, (path) => {
    if (path === "/api/version") return { version: "14.0.0", caps: {} };
    if (path === "/api/ps5/status")
      return state.up
        ? { command_count: 1, instance_id: 1, prior_instance: "clean", version: "14.0.0", ps5_kernel: "r229358/releases/9.60" }
        : { error: "off" };
    if (path === "/api/ps5/apps/installed")
      return { titles: [{ title_id: "PPSA01234", title_name: "Astro Bot", origin: "pkg" }] };
    if (path === "/api/collection/settings")
      return { roots: ["/games"], refresh_secs: null, sweep_sidecars: false, trash_available: true };
    if (path === "/api/collection/library")
      return {
        roots: ["/games"],
        generated_at: "2026-10-08T00:00:00Z",
        summary: { total_games: 1, total_locations: 2, total_size_bytes: 20, duplicates_count: 1, reclaimable_bytes: 0 },
        games: { PPSA00001: HERE },
      };
    if (path === "/api/collection/console")
      return { games: [{ game_id: "PPSA00001", installed: false, dlc_missing: [], non_package_copy: true }] };
    return {};
  });
  await page.goto("/games", { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("collection-card").filter({ hasText: "Astro Bot" })).toBeVisible({ timeout: 30_000 });
  return state;
}

test("the selection bar counts what each button acts on", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: "Select", exact: true }).click();
  await page.getByTestId("collection-card").filter({ hasText: "Astro Bot" }).click();
  await expect(page.getByText("1 selected")).toBeVisible();
  // Only on the PS5: nothing here to send, check or convert.
  for (const name of ["Send to PS5…", "Check copies", "Convert"])
    await expect(page.getByRole("button", { name, exact: true })).toBeDisabled();
  await page.getByTestId("collection-card").filter({ hasText: "Kept here" }).click();
  await expect(page.getByText("2 selected")).toBeVisible();
  await expect(page.getByRole("button", { name: "Send to PS5… (1)" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Check copies (2)" })).toBeEnabled();
});

test("an emptied grid names what narrows it and clears it", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: /^Not installed/ }).click();
  await page.getByLabel("Search the collection").fill("zzz");
  await expect(page.getByText("No games match")).toBeVisible();
  await expect(page.getByText("Showing only: “zzz” · Not installed")).toBeVisible();
  await page.getByRole("button", { name: "Clear search and filters" }).click();
  await expect(page.getByTestId("collection-card")).toHaveCount(2);
});
