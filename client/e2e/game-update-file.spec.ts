import { expect, test } from "@playwright/test";
import { routeEngine, seedConsole } from "./fixtures/engine";

// "I have an update for this game": the Updates tab takes a file from anywhere, says when it is
// another game's, and queues it when it is this game's.

const ID = "PPSA01234";
const file = (name: string) => ({ name, path: `/${name}`, is_dir: false, size: 1024, mtime: 1 });

test("an update file picked on a game's page is checked, then queued", async ({ page }) => {
  await seedConsole(page);
  await routeEngine(page, (path, req) => {
    if (path === "/api/version") return { version: "14.0.0", caps: {} };
    if (path === "/api/ps5/status")
      return { command_count: 1, instance_id: 1, prior_instance: "clean", ps5_kernel: "r1/releases/12.60", ucred_elevated: true, version: "14.0.0" };
    if (path === `/api/games/${ID}`)
      return {
        title_id: ID,
        title: "Astro",
        platform: "PS5",
        cover: null,
        copies: [],
        consoles: [{ host: "192.168.1.100", read_at: Math.floor(Date.now() / 1000), installed: true, version: "01.002", dlc_missing: [] }],
      };
    if (path === "/api/ps5/pkg/scan-external") return { packages: [] };
    if (path === "/api/remote/connections") return { connections: [] };
    if (path === "/api/local/storage-roots") return ["/"];
    if (path === "/api/local/list-dir") return [file("astro-104.pkg"), file("other.pkg")];
    if (path === "/api/pkg/parse-split") {
      const other = (req.postDataJSON() as { path: string }).path.includes("other");
      return {
        head: other
          ? { title_id: "CUSA00900", title: "Bloodborne", category: "gp", app_ver: "01.09", content_id: "" }
          : { title_id: ID, title: "Astro", category: "gp", app_ver: "01.004", content_id: `UP0000-${ID}_00-ASTRO0000000000` },
        total_size: 1024,
      };
    }
    return undefined;
  });
  await page.goto(`/games/${ID}?tab=updates`, { waitUntil: "domcontentloaded" });
  await expect(page.getByText(/or in your game folders/)).toBeVisible({ timeout: 30_000 });
  const pick = async (name: string) => {
    await page.getByRole("button", { name: "Choose an update file…" }).click();
    await page.getByRole("dialog").getByText(name, { exact: true }).click();
  };
  await pick("other.pkg");
  await expect(page.getByTestId("game-pkgs-pick").getByRole("alert")).toContainText("Bloodborne · CUSA00900");
  await pick("astro-104.pkg");
  await expect(page.getByTestId("game-pkgs-pick").getByRole("alert")).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => window.localStorage.getItem("ps5upload.uploadQueue.v1") ?? JSON.stringify({ ...window.localStorage })))
    .toContain("astro-104.pkg");
});
