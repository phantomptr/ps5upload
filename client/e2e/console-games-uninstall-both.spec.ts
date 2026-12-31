import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";

// Uninstall in Minion of a game that was added from a folder and is installed from a package as
// well (#1416): the package goes, so the question must not say the game's files stay. The helper's
// API is stood in for. Needs `npm run build:console` first.

const ORIGIN = "http://console.test";
const G = 1024 ** 3;
const dir = (name: string) => ({ name, kind: "dir", size: 0, mtime: 0 });

for (const [width, height] of [[1280, 800], [320, 640]]) {
  for (const both of [true, false]) {
    test(`${both ? "folder and package" : "folder only"} at ${width} px`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const errors: string[] = [];
      let uninstall: unknown = null;
      const deleted: unknown[] = [];
      await page.addInitScript(() => localStorage.setItem("ps5upload.console.tourSeen", "1"));
      page.on("pageerror", (e) => errors.push(e.message));
      const html = readFileSync(resolve(process.cwd(), "dist-console/index.html"), "utf8");
      await page.route(`${ORIGIN}/**`, async (route) => {
        const url = new URL(route.request().url());
        if (!url.pathname.startsWith("/api/")) {
          if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: html });
          return route.fulfill({ status: 404, body: "" });
        }
        const json = (body: unknown) => route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
        const body = (route.request().postDataJSON() ?? {}) as { path?: string };
        switch (url.pathname) {
          case "/api/token":
            return json({ token: "test" });
          case "/api/status":
            return json({ version: "14.0.21", firmware: "12.40", model: "CFI-1215A", temp_c: 54, running: null, tz_min: 0 });
          case "/api/volumes":
            return json({ volumes: [{ path: "/mnt/ext1", mount_from: "/dev/nvme1", total_bytes: 800 * G, free_bytes: 163 * G, writable: true }] });
          case "/api/fs/list":
            return json({
              entries: ["/user/appmeta", "/mnt/ext1/user/app"].includes(body.path ?? "")
                ? [dir("PPSA00001")]
                : body.path === "/data/homebrew/Game"
                  ? [dir("sce_sys"), { name: "eboot.bin", kind: "file", size: 2 * G, mtime: 0 }]
                  : [],
              path: body.path ?? "",
              truncated: false,
            });
          case "/api/fs/stat":
            if (both && body.path === "/mnt/ext1/user/app/PPSA00001/app.pkg") return json({ kind: "file", size: 40 * G });
            if (body.path === "/data/homebrew/Game") return json({ kind: "dir", size: 0 });
            if (body.path === "/data/homebrew/Game/sce_sys/param.json") return json({ kind: "file", size: 10 });
            return json({ missing: true });
          case "/api/apps/registered":
            return json({ more: false, reply: { apps: [{ title_id: "PPSA00001", title_name: "Both Ways", src: "/data/homebrew/Game", image_backed: false }] } });
          case "/api/apps/uninstall":
            uninstall = body;
            return json({ still_present: false });
          case "/api/fs/delete":
            deleted.push(body);
            return json({});
          default:
            return json({});
        }
      });
      await page.goto(`${ORIGIN}/`);
      await page.locator('[data-rail-id="games"]').click({ timeout: 20_000 });
      await page.locator('[data-action="games-view-installed"]').click();
      await page.locator('[data-title-id="PPSA00001"]').first().click({ timeout: 20_000 });
      await page.locator('[data-game-action="uninstall"]').click();
      const ask = page.getByRole("alertdialog");
      const removesIt = ask.getByText("This removes the game from the PS5.", { exact: false });
      const deleteFolder = ask.getByRole("button", { name: "Uninstall and delete" });
      if (both) {
        await expect(removesIt).toBeVisible();
        await expect(deleteFolder).toHaveCount(0);
        await expect(ask.getByText("stay", { exact: false })).toHaveCount(0);
      } else {
        await expect(deleteFolder).toBeVisible();
        await expect(removesIt).toHaveCount(0);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      await page.screenshot({ path: `../output/playwright/minion-uninstall-${both ? "both" : "folder"}-${width}.png` });
      if (both) {
        await ask.getByRole("button", { name: "Uninstall", exact: true }).click();
        // The plain uninstall: never "registration_only", which leaves the package.
        await expect.poll(() => uninstall).toEqual({ title_id: "PPSA00001" });
        expect(deleted).toEqual([]);
      } else {
        await ask.getByRole("button", { name: "Uninstall only" }).click();
        // The question said its folder stays: only its registration is taken off.
        await expect.poll(() => uninstall).toEqual({ title_id: "PPSA00001", registration_only: true });
        expect(deleted).toEqual([]);
      }
      expect(errors).toEqual([]);
    });
  }
}

// The game's package is there, but the look at it failed: the question is about the folder alone,
// so the uninstall is too, and the helper's refusal is said in words.
test("a package the look could not see is refused, not uninstalled", async ({ page }) => {
  let uninstall: unknown = null;
  await page.addInitScript(() => localStorage.setItem("ps5upload.console.tourSeen", "1"));
  const html = readFileSync(resolve(process.cwd(), "dist-console/index.html"), "utf8");
  await page.route(`${ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (!url.pathname.startsWith("/api/")) {
      if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: html });
      return route.fulfill({ status: 404, body: "" });
    }
    const json = (body: unknown, status = 200) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    const body = (route.request().postDataJSON() ?? {}) as { path?: string };
    switch (url.pathname) {
      case "/api/token":
        return json({ token: "test" });
      case "/api/status":
        return json({ version: "14.0.21", firmware: "12.40", model: "CFI-1215A", temp_c: 54, running: null, tz_min: 0 });
      case "/api/volumes":
        return json({ volumes: [{ path: "/mnt/ext1", mount_from: "/dev/nvme1", total_bytes: 800 * G, free_bytes: 163 * G, writable: true }] });
      case "/api/fs/list":
        return json({
          entries: ["/user/appmeta", "/mnt/ext1/user/app"].includes(body.path ?? "")
            ? [dir("PPSA00001")]
            : body.path === "/data/homebrew/Game"
              ? [dir("sce_sys"), { name: "eboot.bin", kind: "file", size: 2 * G, mtime: 0 }]
              : [],
          path: body.path ?? "",
          truncated: false,
        });
      case "/api/fs/stat":
        if (body.path?.endsWith("/app.pkg")) return json({ error: "fs_stat_failed" }, 500);
        if (body.path === "/data/homebrew/Game") return json({ kind: "dir", size: 0 });
        if (body.path === "/data/homebrew/Game/sce_sys/param.json") return json({ kind: "file", size: 10 });
        return json({ missing: true });
      case "/api/apps/registered":
        return json({ more: false, reply: { apps: [{ title_id: "PPSA00001", title_name: "Both Ways", src: "/data/homebrew/Game", image_backed: false }] } });
      case "/api/apps/uninstall":
        uninstall = body;
        return json({ error: "unregister_title_installed:m2" }, 409);
      default:
        return json({});
    }
  });
  await page.goto(`${ORIGIN}/`);
  await page.locator('[data-rail-id="games"]').click({ timeout: 20_000 });
  await page.locator('[data-action="games-view-installed"]').click();
  await page.locator('[data-title-id="PPSA00001"]').first().click({ timeout: 20_000 });
  await page.locator('[data-game-action="uninstall"]').click();
  const ask = page.getByRole("alertdialog");
  await ask.getByRole("button", { name: "Uninstall only" }).click();
  await expect.poll(() => uninstall).toEqual({ title_id: "PPSA00001", registration_only: true });
  await expect(page.getByText("also installed from a package", { exact: false })).toBeVisible();
});
