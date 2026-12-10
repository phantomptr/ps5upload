import { expect, test, type Page, type Route } from "@playwright/test";

// Files tells an action that failed from a folder that could not be read, opens a
// notification's folder on the console it is on, and a phone's row menu reaches what the
// right-click menu has. The engine here is a fake.

const PRO = "192.168.0.5";
const PHAT = "192.168.0.6";

interface Fake {
  /** Every folder listing asked for, as "<console> <path>". */
  listed: string[];
}

async function fakeEngine(page: Page): Promise<Fake> {
  const fake: Fake = { listed: [] };
  await page.addInitScript(
    ([pro, phat]) => {
      // Only the first load: a reload keeps the console the app selected.
      if (window.localStorage.getItem("ps5upload.roster.v1")) return;
      window.localStorage.setItem("ps5upload.host", pro);
      window.localStorage.setItem(
        "ps5upload.roster.v1",
        JSON.stringify({
          profiles: [
            { id: "pro", name: "Pro", host: pro },
            { id: "phat", name: "Phat", host: phat },
          ],
          active_id: "pro",
        }),
      );
    },
    [PRO, PHAT],
  );
  const json = (route: Route, body: unknown, status = 200) =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  await page.route(
    (u) => u.pathname.startsWith("/api/"),
    async (route) => {
      const url = new URL(route.request().url());
      const p = url.pathname;
      const addr = url.searchParams.get("addr") ?? "";
      if (p === "/api/version") return json(route, { caps: { rar: true }, version: "7.0.29" });
      if (p === "/api/ps5/status")
        return json(route, {
          command_count: 1,
          instance_id: 1,
          prior_instance: "clean",
          ps5_kernel: "r229358/releases/13.60",
          ucred_elevated: true,
          version: "7.0.29",
        });
      if (p === "/api/ps5/volumes") return json(route, { volumes: [] });
      if (p === "/api/ps5/list-dir") {
        const dir = url.searchParams.get("path") ?? "/data";
        fake.listed.push(`${addr.split(":")[0]} ${dir}`);
        return json(route, {
          path: dir,
          entries: [
            { name: "homebrew", kind: "dir", size: 0, mtime: 1791360199 },
            { name: "notes.txt", kind: "file", size: 12, mtime: 1791360199 },
          ],
          truncated: false,
          total_scanned: 2,
          returned: 2,
        });
      }
      if (p === "/api/ps5/fs/delete") return json(route, { error: "fs_delete_errno_13" }, 500);
      if (p === "/api/jobs") return json(route, []);
      return json(route, {});
    },
  );
  return fake;
}

test("a failed delete has its own card with Dismiss, not the folder-read error", async ({ page }) => {
  await fakeEngine(page);
  await page.goto("/files", { waitUntil: "domcontentloaded" });
  const main = page.getByRole("main");
  const row = main.locator("li", { hasText: "notes.txt" });
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete", exact: true }).click();

  const card = main.getByTestId("fs-action-error");
  await expect(card).toBeVisible();
  await expect(card).toContainText("That didn't work");
  await expect(card.getByRole("button", { name: "Retry" })).toHaveCount(0);
  await expect(main.getByText("Couldn't read this folder")).toHaveCount(0);
  // The folder is still listed under it.
  await expect(row).toBeVisible();
  await card.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(card).toHaveCount(0);
});

test("a folder link that names another console opens there, not on the selected one", async ({ page }) => {
  const fake = await fakeEngine(page);
  await page.goto("/files", { waitUntil: "domcontentloaded" });
  const main = page.getByRole("main");
  await expect(main.locator("li", { hasText: "notes.txt" })).toBeVisible({ timeout: 30_000 });

  await page.goto(`/files?path=${encodeURIComponent("/data/out put")}&console=${PHAT}`, {
    waitUntil: "domcontentloaded",
  });
  await expect.poll(() => fake.listed, { timeout: 30_000 }).toContain(`${PHAT} /data/out put`);
  expect(fake.listed).not.toContain(`${PRO} /data/out put`);
  // The address is plain again, so Back or a reload does not jump consoles.
  await expect(page).toHaveURL(/\/files$/);
});

test.describe("phone", () => {
  test.use({ viewport: { width: 360, height: 800 }, hasTouch: true });

  test("the row's ⋮ menu has Copy path, before Delete", async ({ page }) => {
    await fakeEngine(page);
    await page.goto("/files", { waitUntil: "domcontentloaded" });
    const main = page.getByRole("main");
    await expect(main.getByRole("button", { name: "notes.txt", exact: true })).toBeVisible({ timeout: 30_000 });
    await main.getByRole("button", { name: "Actions for notes.txt" }).click();
    const menu = page.getByTestId("fs-row-menu");
    await expect(menu.getByRole("menuitem", { name: "Copy path", exact: true })).toBeVisible();
    await expect(menu.getByRole("menuitem").last()).toHaveText("Delete");
  });
});
