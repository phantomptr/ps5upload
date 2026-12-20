import { expect, test } from "@playwright/test";
import { routeEngine, seedConsole } from "./fixtures/engine";

// #1299: an install started on the PS5 itself (PS5Upload Minion, from a share) showed only on the
// TV. The web UI (no desktop app here) reads the console's own tasks with its status tick and
// lists them on Home and on Upload & Install, with how far along they are.

const GiB = 1024 ** 3;

test("an install started in Minion shows on Home and on Upload & Install", async ({ page }) => {
  await seedConsole(page);
  let done = 66 * GiB;
  await routeEngine(page, (path) => {
    if (path === "/api/version") return { caps: {}, version: "7.0.29" };
    if (path === "/api/ps5/status") return { version: "13.1.49", instance_id: 1, ucred_elevated: true };
    if (path === "/api/ps5/console-tasks") {
      done += GiB;
      return {
        ok: true,
        supported: true,
        tasks: [
          {
            id: "a".repeat(32),
            kind: "pkg_install",
            state: "running",
            name: "UP0001-PPSA00001_00-GAME000000000001-A0100-V0103.pkg",
            files_done: 0,
            files_total: 0,
            bytes_done: done,
            bytes_total: 207 * GiB,
            age_s: 0,
            elapsed_s: 3600,
            cancellable: true,
          },
        ],
      };
    }
    if (path === "/api/jobs") return [];
    return undefined;
  });
  await page.goto("/", { waitUntil: "domcontentloaded" });
  const home = page.getByTestId("ps5-started-tasks");
  await expect(home).toBeVisible({ timeout: 30_000 });
  await expect(home).toContainText("Started on the PS5");
  await expect(home).toContainText("Installing");
  await expect(home).toContainText("A0100-V0103.pkg");
  await expect(home).toContainText("GiB / 207 GiB");
  // Speed and time left once a second reading came in.
  await expect(home).toContainText(/iB\/s/, { timeout: 60_000 });

  await page.goto("/send", { waitUntil: "domcontentloaded" });
  const send = page.getByTestId("ps5-started-tasks");
  await expect(send).toBeVisible({ timeout: 30_000 });
  await expect(send).toContainText("A0100-V0103.pkg");
});
