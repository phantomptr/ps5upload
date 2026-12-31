import { expect, test, type Page } from "@playwright/test";
import { routeEngine, seedConsole } from "./fixtures/engine";

// Uninstall on a game's page. Where the question says the game's files stay (a game added from a
// folder), only its registration is taken off: a package of the same game that the look could not
// see is then refused by the PS5's helper instead of uninstalled. A package install is the plain
// uninstall, as before. The engine is stood in for.

async function open(page: Page, origin: "registered" | "pkg") {
  const sent: Record<string, unknown>[] = [];
  await seedConsole(page);
  await routeEngine(page, (path, req) => {
    const body = req.method() === "POST" ? ((req.postDataJSON() ?? {}) as Record<string, unknown>) : {};
    switch (path) {
      case "/api/version":
        return { version: "14.0.21", caps: {} };
      case "/api/ps5/status":
        return { command_count: 1, instance_id: 1, prior_instance: "clean", version: "14.0.21" };
      case "/api/ps5/apps/installed":
        return {
          titles: [
            origin === "registered"
              ? { title_id: "PPSA00002", title_name: "Folder game", origin, source: "/data/homebrew/Folder" }
              : { title_id: "PPSA00002", title_name: "Folder game", origin, source: "" },
          ],
        };
      case "/api/ps5/process/list":
        return { ok: true, truncated: false, processes: [] };
      case "/api/games/PPSA00002":
        return { title_id: "PPSA00002", title: "Folder game", platform: "PS5", cover: null, copies: [], consoles: [] };
      case "/api/ps5/smp/status":
        return { running: false, errors: [], kraken: { running: false, api: false, version: "", folders: [], games: [], title_ids: [] } };
      // What the game runs from could not be read: nothing to offer, and no proof of a package.
      case "/api/ps5/app/uninstall-source":
        return { offer: false, reason: "unreadable" };
      case "/api/ps5/fs/stat":
        return { exists: false };
      case "/api/ps5/app/unregister":
        sent.push(body);
        return { ok: true, still_present: false };
      default:
        return undefined;
    }
  });
  await page.goto("/games/PPSA00002", { waitUntil: "domcontentloaded" });
  await page.getByRole("main").getByRole("button", { name: "Uninstall", exact: true }).first().click({ timeout: 30_000 });
  return { sent, ask: page.getByRole("alertdialog") };
}

test("a folder game: the question says its files stay, and only its registration is taken off", async ({ page }) => {
  const { sent, ask } = await open(page, "registered");
  await expect(ask).toContainText("not deleted");
  await ask.getByRole("button", { name: "Uninstall", exact: true }).click();
  await expect.poll(() => sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ title_id: "PPSA00002", registration_only: true });
});

test("a package install: the plain uninstall", async ({ page }) => {
  const { sent, ask } = await open(page, "pkg");
  await expect(ask).toContainText("You can reinstall it later from the package");
  await ask.getByRole("button", { name: "Uninstall", exact: true }).click();
  await expect.poll(() => sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ title_id: "PPSA00002", registration_only: false });
});
