import { expect, test, type Page } from "@playwright/test";
import { routeEngine } from "./fixtures/engine";

// #580's report: several packages picked or dropped together could only be uploaded first (the
// review list had no Stream & install since Upload and Install Package became one screen in
// 8.7.0). Install sends the list's packages straight from this computer, in its order; anything
// else in it uploads in the same click. A PS5 that can't connect back gets them copied first.

async function fakeEngine(page: Page, reach: { blocked?: boolean } = {}) {
  await page.addInitScript(() => window.localStorage.setItem("ps5upload.host", "192.168.1.100"));
  await routeEngine(page, (path, req) => {
    let body: unknown = {};
    if (path === "/api/version") body = { version: "10.0.1", caps: {} };
    if (path === "/api/ps5/status") body = { ok: true };
    if (path === "/api/ps5/volumes") body = { volumes: [] };
    if (path === "/api/pkg/install/reach") body = { reach: null, net_diag: null, ...reach };
    if (path === "/api/files/upload") {
      const name = /filename="([^"]+)"/.exec(req.postDataBuffer()?.toString("latin1") ?? "")?.[1] ?? "x";
      body = { upload_id: `up-${name}`, path: `/tmp/staged/${name}`, size: 5, filename: name };
    }
    if (path === "/api/pkg/parse-split") {
      const p = (req.postDataJSON() as { path: string }).path;
      const game = p.includes("GameA") ? "CUSA00001" : "CUSA00002";
      // The name says what it is: an update (gp), a DLC (ac), else a game (gd).
      const category = p.includes("Update") ? "gp" : p.includes("DLC") ? "ac" : "gd";
      body = { head: { content_id: `UP0000-${game}_00-0000000000000000`, title: p, category, platform: "ps4" }, parts: [], total_size: 1 << 30 };
    }
    return body;
  });
  await page.goto("/send", { waitUntil: "domcontentloaded" });
}

const pkg = (name: string) => ({ name, mimeType: "application/octet-stream", buffer: Buffer.from(name) });

test("several packages install from the review list; the rest uploads", async ({ page }) => {
  await fakeEngine(page);
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "From this device…", exact: true }).click();
  await (await chooser).setFiles([
    pkg("GameA.pkg"),
    pkg("GameB.pkg"),
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello") },
  ]);
  const stream = page.getByTestId("batch-install");
  await expect(stream).toHaveText("Install 2 and upload 1", { timeout: 20_000 });
  await expect(stream).toBeEnabled();
  await stream.click();
  // Both packages are on the queue as stream installs (nothing copied to the PS5 first), in order.
  const rows = page.getByText(/Stream install from this computer/);
  await expect(rows).toHaveCount(2, { timeout: 20_000 });
  const text = await page.locator("body").innerText();
  expect(text.indexOf("GameA")).toBeGreaterThanOrEqual(0);
  expect(text.indexOf("GameA")).toBeLessThan(text.indexOf("GameB"));
  // The review list is done with.
  await expect(stream).toHaveCount(0);
});

test("one package: one Install button, Upload & install behind More actions", async ({ page }) => {
  await fakeEngine(page);
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "From this device…", exact: true }).click();
  await (await chooser).setFiles([pkg("GameA.pkg")]);
  const install = page.getByTestId("upload-install");
  await expect(install).toHaveText("Install", { timeout: 20_000 });
  const bar = page.getByTestId("upload-actions");
  await expect(bar.getByText("Stream & install")).toHaveCount(0);
  await bar.getByRole("button", { name: "More actions" }).click();
  await expect(page.getByRole("menuitem", { name: /^Upload & install/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await install.click();
  await expect(page.getByText(/Stream install from this computer/)).toHaveCount(1, { timeout: 20_000 });
});

test("a PS5 that can't connect to this computer: Install copies the package there first, and says why", async ({ page }) => {
  await fakeEngine(page, { blocked: true });
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "From this device…", exact: true }).click();
  await (await chooser).setFiles([pkg("GameA.pkg")]);
  const why = page.getByTestId("install-way-upload");
  await expect(why).toContainText("The PS5 can't connect to this computer", { timeout: 20_000 });
  await expect(why.getByRole("button", { name: "Check again", exact: true })).toBeVisible();
  // The switch for a plain upload is no reason for Install not to install.
  await page.getByRole("switch", { name: "Install automatically once the upload finishes" }).click();
  await page.getByTestId("upload-install").click();
  const row = page.getByTestId("queue-row").first();
  await expect(row).toContainText("/user/data/ps5upload/pkg_library/", { timeout: 20_000 });
  await expect(row).toContainText("install after upload");
  await expect(page.getByText(/Stream install from this computer/)).toHaveCount(0);
});

test("a game streams before its update and DLC, whatever order they were dropped in", async ({ page }) => {
  await fakeEngine(page);
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "From this device…", exact: true }).click();
  await (await chooser).setFiles([pkg("GameA-Update.pkg"), pkg("GameA-DLC.pkg"), pkg("GameA.pkg")]);
  const stream = page.getByTestId("batch-install");
  await expect(stream).toHaveText("Install 3", { timeout: 20_000 });
  await stream.click();
  const rows = page.getByText(/Stream install from this computer/);
  await expect(rows).toHaveCount(3, { timeout: 20_000 });
  const text = await page.locator("body").innerText();
  const at = (name: string) => text.indexOf(`${name}\n`);
  expect(at("GameA.pkg")).toBeGreaterThanOrEqual(0);
  expect(at("GameA.pkg")).toBeLessThan(at("GameA-Update.pkg"));
  expect(at("GameA-Update.pkg")).toBeLessThan(at("GameA-DLC.pkg"));
});
