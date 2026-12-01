import { expect, test, type Page } from "@playwright/test";

// #1040: the file picker kept one last folder for every section. Picking a payload, then a game
// on Upload & Install, opened the game picker in the payload folder. Each picker now opens in the
// folder its own kind of pick last used. Here the web UI browses a fake engine's disk, picking
// on the Workshop and on Upload & Install (the web UI's payload send reads this device instead).

const TREE: Record<string, { name: string; path: string; is_dir: boolean; size: number }[]> = {
  "/": [
    { name: "dumps", path: "/dumps", is_dir: true, size: 0 },
    { name: "games", path: "/games", is_dir: true, size: 0 },
  ],
  "/dumps": [{ name: "dump.exfat", path: "/dumps/dump.exfat", is_dir: false, size: 1024 }],
  "/games": [{ name: "game.pkg", path: "/games/game.pkg", is_dir: false, size: 4096 }],
};

async function fakeEngine(page: Page) {
  await page.addInitScript(() => window.localStorage.setItem("ps5upload.host", "192.168.1.100"));
  await page.route(
    (url) => url.pathname.startsWith("/api/"),
    async (route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      let body: unknown = {};
      if (path === "/api/version") body = { version: "13.0.15", caps: {} };
      if (path === "/api/ps5/status") body = { ok: true };
      if (path === "/api/ps5/volumes") body = { volumes: [] };
      if (path === "/api/remote/connections") body = { connections: [] };
      if (path === "/api/local/storage-roots") body = ["/"];
      if (path === "/api/local/list-dir") body = TREE[url.searchParams.get("path") ?? ""] ?? [];
      await route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
    },
  );
}

/** The open picker, once it lists `row` in the folder `folder`. */
async function openedIn(page: Page, folder: string, row: string) {
  const picker = page.getByRole("dialog");
  await expect(picker.getByText(row, { exact: true })).toBeVisible();
  await expect(picker.getByText(folder, { exact: true }).first()).toBeVisible();
  return picker;
}

async function chooseWorkshopFile(page: Page) {
  await page.goto("/workshop", { waitUntil: "domcontentloaded" });
  await page.getByRole("main").getByRole("button", { name: "Choose file", exact: true }).click();
}

async function chooseUploadFile(page: Page) {
  await page.goto("/upload", { waitUntil: "domcontentloaded" });
  await page.getByRole("main").getByRole("button", { name: "Choose file", exact: true }).first().click();
}

async function tickAndAdd(page: Page, folder: string, file: string) {
  const picker = page.getByRole("dialog");
  await picker.getByText(folder, { exact: true }).click();
  await picker.getByRole("checkbox", { name: `Include ${file}` }).check();
  await picker.getByRole("button", { name: /^Add 1/ }).click();
  await expect(picker).toBeHidden();
}

test("the Workshop and Upload & Install each reopen in their own folder", async ({ page }) => {
  await fakeEngine(page);

  // First Workshop pick: nothing remembered, so the picker starts at the root.
  await chooseWorkshopFile(page);
  await openedIn(page, "/", "dumps");
  await tickAndAdd(page, "dumps", "dump.exfat");

  // Upload & Install has no folder of its own yet: the root, not the Workshop's folder.
  await chooseUploadFile(page);
  await openedIn(page, "/", "games");
  await tickAndAdd(page, "games", "game.pkg");

  // Back and forth: each opens where its own last pick was.
  await chooseWorkshopFile(page);
  const picker = await openedIn(page, "/dumps", "dump.exfat");
  await picker.getByRole("button", { name: "Cancel" }).click();

  await chooseUploadFile(page);
  await openedIn(page, "/games", "game.pkg");
});
