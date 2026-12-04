import { expect, test, type Page, type Route } from "@playwright/test";

// #1068: browsing a saved server on a phone, each file's View, Install and Send to PS5 sat beside
// its name and took the whole row, so the name was cut to nothing and its size ran under "View",
// held upright or sideways. The buttons now go under the name when there is no room beside it.
// Files' drive menu also offers each saved server, to copy a file from it into the open folder.

const HOST = "192.168.0.5";
const PKG = "UP0001-PPSA01234_00-SOMEGAMENAME0000-A0100-V0100.pkg";
const BIN = "Some.Game.Backup.Notes.bin";
const SHOTS = process.env.PS5UPLOAD_SHOT_DIR;

async function fakeEngine(page: Page) {
  await page.addInitScript((host) => window.localStorage.setItem("ps5upload.host", host), HOST);
  const json = (route: Route, body: unknown) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  await page.route(
    (u) => u.pathname.startsWith("/api/"),
    async (route) => {
      const url = new URL(route.request().url());
      const p = url.pathname;
      if (p === "/api/version") return json(route, { caps: {}, version: "13.0.22" });
      if (p === "/api/ps5/status") return json(route, { instance_id: 1, ucred_elevated: true, version: "13.0.22" });
      if (p === "/api/ps5/volumes")
        return json(route, {
          volumes: [
            { path: "/data", fs_type: "nullfs", total_bytes: 900e9, free_bytes: 400e9, allocatable_bytes: 398e9, writable: true, is_placeholder: false },
          ],
        });
      if (p === "/api/ps5/list-dir")
        return json(route, {
          path: url.searchParams.get("path") ?? "/data",
          entries: [{ name: "homebrew", kind: "dir", size: 0, mtime: 1 }],
          truncated: false,
          total_scanned: 1,
          returned: 1,
        });
      if (p === "/api/remote/connections")
        return json(route, {
          connections: [
            { id: "nas1", name: "Samsung", protocol: "smb", host: "10.0.0.5", port: 445, share: "Download", user: "", start_path: "/", host_key: null, has_secret: false },
          ],
        });
      if (p === "/api/remote/list")
        return json(route, {
          entries: [
            { name: PKG, is_dir: false, size: 2_560_000_000, mtime: null },
            { name: BIN, is_dir: false, size: 826_000_000, mtime: null },
          ],
          next_cursor: null,
        });
      return json(route, {});
    },
  );
}

for (const [how, viewport] of [
  ["upright", { width: 412, height: 915 }],
  ["sideways", { width: 915, height: 412 }],
] as const) {
  test(`a saved server's file names stay readable on a phone held ${how} (#1068)`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await fakeEngine(page);
    await page.goto("/shared-folders", { waitUntil: "domcontentloaded" });
    await page.getByRole("main").getByRole("button", { name: "Browse", exact: true }).first().click();

    const picker = page.getByRole("dialog");
    await expect(picker.locator(`[data-picker-name="${BIN}"]`)).toBeVisible();
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/1068-share-browse-${how}.png` });
    for (const name of [PKG, BIN]) {
      const row = picker.locator(`[data-picker-name="${name}"]`);
      await expect(row).toBeVisible();
      const label = row.getByText(name, { exact: true });
      const box = await label.boundingBox();
      if (!box) throw new Error("no box");
      // Room for a readable name (12rem), not a sliver.
      expect(box.width).toBeGreaterThanOrEqual(180);
      // The buttons never sit on top of the name or its size.
      const actions = row.locator("xpath=following-sibling::*[@data-picker-actions]");
      const a = await actions.boundingBox();
      const r = await row.boundingBox();
      if (!a || !r) throw new Error("no box");
      const overlaps = a.x < r.x + r.width - 1 && a.y < r.y + r.height - 1 && a.y + a.height > r.y + 1;
      expect(overlaps).toBe(false);
    }
    await expect(picker.getByRole("button", { name: "Send to PS5" }).first()).toBeVisible();
  });
}

test("Files' drive menu on a phone offers a saved server to copy from (#1068)", async ({ page }) => {
  await page.setViewportSize({ width: 412, height: 915 });
  await fakeEngine(page);
  await page.goto("/files", { waitUntil: "domcontentloaded" });
  const main = page.getByRole("main");
  await expect(main.getByText("homebrew", { exact: true })).toBeVisible({ timeout: 30_000 });

  await main.getByRole("button", { name: "Drives", exact: true }).click();
  await expect(page.getByRole("menuitem").first()).toBeVisible();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/1068-files-drives-menu.png` });
  const item = page.getByRole("menuitem", { name: "Copy here from Samsung…" });
  await expect(item).toBeVisible();
  await item.click();

  const picker = page.getByRole("dialog");
  await expect(picker.getByText("Pick files to copy onto the PS5")).toBeVisible();
  await expect(picker.getByText(BIN, { exact: true })).toBeVisible();
});
