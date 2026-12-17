import { expect, test } from "@playwright/test";
import { routeEngine } from "./fixtures/engine";

// An app the PS5 has installed shows on the Games grid like a game: its ⋯ menu hides it, the
// Hidden chip (there once something is hidden) shows only it, and its menu brings it back.

test("hide an app from the Games grid and show it again", async ({ page }) => {
  await page.addInitScript(() =>
    window.localStorage.setItem("ps5upload.host", "192.168.1.100"),
  );
  await routeEngine(page, (path) => {
    if (path === "/api/version") return { version: "9.1.0", caps: {} };
    if (path === "/api/ps5/status")
      return { command_count: 1, instance_id: 1, prior_instance: "clean", version: "9.1.0" };
    if (path === "/api/ps5/apps/installed")
      return {
        titles: [
          { title_id: "PPSA01234", title_name: "Astro Bot", origin: "pkg" },
          { title_id: "PPSA09999", title_name: "Media Player", origin: "pkg" },
        ],
      };
    return {};
  });
  await page.goto("/games", { waitUntil: "domcontentloaded" });
  const cards = page.getByTestId("collection-card");
  const app = cards.filter({ hasText: "Media Player" });
  const game = cards.filter({ hasText: "Astro Bot" });
  const chip = page.getByTestId("collection-hidden-chip");
  await expect(app).toBeVisible({ timeout: 30_000 });
  await expect(chip).toHaveCount(0);

  await page.getByRole("button", { name: "More actions: Media Player" }).click();
  await page.getByRole("menuitem", { name: "Hide from Games" }).click();
  await expect(app).toHaveCount(0);
  await expect(game).toBeVisible();
  await expect(chip).toHaveText(/Hidden\s*1/);

  // On: only the hidden titles, and All is no longer the pressed chip.
  const all = page.getByRole("group", { name: "Filters" }).getByRole("button", { name: /^All/ });
  await chip.click();
  await expect(chip).toHaveAttribute("aria-pressed", "true");
  await expect(all).toHaveAttribute("aria-pressed", "false");
  await expect(app).toBeVisible();
  await expect(game).toHaveCount(0);

  // All switches the Hidden filter off, like any other chip.
  await all.click();
  await expect(chip).toHaveAttribute("aria-pressed", "false");
  await expect(app).toHaveCount(0);
  await expect(game).toBeVisible();

  // The last hidden title shown again: the chip goes, and the grid is back on All.
  await chip.click();
  await page.getByRole("button", { name: "More actions: Media Player" }).click();
  await page.getByRole("menuitem", { name: "Show in Games" }).click();
  await expect(chip).toHaveCount(0);
  await expect(app).toBeVisible();
  await expect(game).toBeVisible();

  // The chip went off with it: hiding again takes the app off the grid.
  await page.getByRole("button", { name: "More actions: Media Player" }).click();
  await page.getByRole("menuitem", { name: "Hide from Games" }).click();
  await expect(app).toHaveCount(0);
});
