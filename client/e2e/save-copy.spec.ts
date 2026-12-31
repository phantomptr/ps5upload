import { expect, test, type Route } from "@playwright/test";

// Save Data around what people do with saves (#612): Back up now and the "Backed up …" line,
// Restore… with Restore to another user, Copy to › Another user on this PS5, and Open with
// readable part names (the console's own sdimg_sce_bu_* copies never offered).

const HOST = "192.168.1.100";
const T = "PPSA01650";
const ANN = 0x10000000;
const BEN = 0x20000000;
const CY = 0x30000000;
const folder = (u: number) => `/user/home/${u.toString(16)}/savedata_prospero/${T}`;
const BACKUP = `${T}_user10000000_2026-10-30_120000.zip`;

// Backup times show in the device's own time zone (#928): pin one so the text is known.
// 12:00 UTC is 09:00 in São Paulo (UTC-3, no daylight saving).
test.use({ timezoneId: "America/Sao_Paulo", locale: "en-US" });

function mockEngine(running: string | null = null) {
  const calls = { copyConsole: [] as unknown[], copy: [] as unknown[], restoreTo: [] as unknown[], now: [] as unknown[], open: [] as unknown[] };
  let backedUp = false;
  let waits = false;
  const handler = async (route: Route) => {
    const req = route.request();
    const url = new URL(req.url());
    const json = (b: unknown, status = 200) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(b) });
    switch (url.pathname) {
      case "/api/version":
        return json({ version: "10.6.0", caps: {} });
      case "/api/ps5/status":
        return json({ ok: true });
      case "/api/profile/info":
        return json({
          ok: true,
          uid: ANN,
          uid_hex: "10000000",
          username: "Ann",
          users: [
            { uid: ANN, uid_hex: "10000000", username: "Ann" },
            { uid: BEN, uid_hex: "20000000", username: "Ben" },
            { uid: CY, uid_hex: "30000000", username: "Cy" },
          ],
          // Cy's account was never activated.
          slots: ["Ann", "Ben", "Cy"].map((name, i) => ({
            slot: i + 1,
            name,
            type: name === "Cy" ? "" : "np",
            flags: name === "Cy" ? 0 : 6,
            id: name === "Cy" ? "0x0000000000000000" : `0x000000000000000${i + 1}`,
            activated: name !== "Cy",
            offline_activated: false,
          })),
        });
      case "/api/ps5/saves/list":
        return json({
          saves: [
            { title_id: T, user_id: ANN, path: folder(ANN), size: 8192, mtime: 1761700000, kind: "ps5" },
            { title_id: T, user_id: BEN, path: folder(BEN), size: 4096, mtime: 1761600000, kind: "ps5" },
            { title_id: "PPSA00001", user_id: CY, path: folder(CY).replace(T, "PPSA00001"), size: 1, mtime: 1, kind: "ps5" },
          ],
        });
      case "/api/ps5/list-dir":
        return json({
          entries: ["sdimg_STARBOARD", "sdimg_sce_sdmemory", "sdimg_sce_bu_sce_sdmemory", "sdimg_sce_bu_STARBOARD", "STARBOARD.bin"].map(
            (name) => ({ name, kind: "file", size: 1, mtime: 1 }),
          ),
          truncated: false,
        });
      case "/api/ps5/saves/open": {
        const body = req.postDataJSON() as { image: string };
        // An empty image asks what is open: like the helper, answer with the save opened last.
        const open = calls.open.at(-1);
        if (!body.image) {
          return json(
            open
              ? { mounted: true, image: open, mount_point: "/data/ps5upload/save_mount", kind: "ps5" }
              : { mounted: false, image: "", mount_point: "", kind: "" },
          );
        }
        calls.open.push(body.image);
        return json({ mounted: true, image: body.image, mount_point: "/data/ps5upload/save_mount", kind: "ps5" });
      }
      case "/api/save-backup":
        return json({
          settings: { enabled: true, dir: "/backups", keep: 5, hosts: [HOST] },
          status: { running: false, last_at: 0, backed_up: 0, failed: 0, last_error: null },
        });
      case "/api/save-backup/server":
        return json({
          settings: { mode: "off", target: "", every_hours: 24, keep: 5, hosts: [], users: [] },
          status: { running: false, last_at: 0, last_trigger: "", backed_up: 0, verified: 0, failed: 0, last_error: null, last_verified: null, last_check_at: 0 },
          next_at: null,
        });
      case "/api/save-backup/latest":
        return json({
          latest: backedUp ? [{ title_id: T, user_id: ANN, stamp: "2026-10-30_120000" }] : [],
          waiting: waits ? [{ addr: HOST, title_id: T, user_id: ANN }] : [],
        });
      case "/api/save-backup/now":
        calls.now.push(req.postDataJSON());
        if (running && req.postDataJSON().while_running !== "now") {
          waits = req.postDataJSON().while_running === "later";
          return json({ ok: true, backed_up: false, file: "", openable: null, running, queued: waits });
        }
        backedUp = true;
        return json({ ok: true, backed_up: true, file: BACKUP, running, queued: false });
      case "/api/save-backup/list":
        return json({
          backups:
            url.searchParams.get("title_id") === T && backedUp
              ? [{ file: BACKUP, title_id: T, user_id: ANN, stamp: "2026-10-30_120000", size: 2048 }]
              : [],
        });
      case "/api/save-backup/copy":
        calls.copy.push(req.postDataJSON());
        return json({ ok: true, from: folder(ANN), to: folder(BEN), parts: ["sdimg_STARBOARD", "sdimg_sce_sdmemory"] });
      case "/api/save-backup/restore-to-user":
        calls.restoreTo.push(req.postDataJSON());
        return json({ ok: true, from: BACKUP, to: folder(BEN), parts: ["sdimg_STARBOARD"] });
      case "/api/save-backup/copy-console/targets":
        return json({
          saves: [{ title_id: T, user_id: BEN, path: folder(BEN), size: 1, mtime: 1, kind: "ps5" }],
          users: [
            { uid: BEN, uid_hex: "20000000", username: "Ben there" },
            { uid: CY, uid_hex: "30000000", username: "Cy there" },
          ],
        });
      case "/api/save-backup/copy-console":
        calls.copyConsole.push(req.postDataJSON());
        return json({ ok: true, from: folder(ANN), to: folder(BEN), parts: ["sdimg_STARBOARD"] });
      case "/api/save-backup/switch":
        return json({ running: null, saves: [] });
      case "/api/save-backup/ps2":
        return json({ saves: [] });
      default:
        return json({});
    }
  };
  return { calls, handler };
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript((h) => window.localStorage.setItem("ps5upload.host", h), HOST);
});

test("Copy to another user, Back up now, then Restore to another user", async ({ page }) => {
  const { calls, handler } = mockEngine();
  await page.route((url) => url.pathname.startsWith("/api/"), handler);
  await page.goto("/saves", { waitUntil: "domcontentloaded" });
  // All users, so Ann's and Ben's saves both show.
  await page.getByLabel("Whose saves").selectOption("all", { timeout: 30_000 });
  await expect(page.getByTestId("saves-how")).toBeVisible();
  await expect(page.getByTestId("saves-copy-tip")).toBeVisible();

  const ann = page.getByTestId("save-row").filter({ hasText: "Ann" });
  await expect(ann.getByTestId("save-backup-status")).toHaveText("Not backed up yet");

  // Copy to › Another user on this PS5: Ben has a save; Cy has none, and the copy would become Cy's.
  await ann.getByRole("button", { name: "More for this save" }).click();
  await page.getByTestId("save-copy-to-user").click();
  const picker = page.getByTestId("copy-user-picker");
  await expect(picker.getByTestId("copy-user-target")).toHaveCount(2);
  await expect(picker.getByText("No save of this game yet. The copy becomes this user's save.")).toBeVisible();
  await expect(picker.locator('[data-has-save="false"]')).toBeEnabled();
  // Cy's account isn't activated: said beside Cy, and beside nobody else.
  await expect(picker.getByTestId("copy-user-not-activated")).toHaveCount(1);
  await expect(picker.locator('[data-has-save="false"]')).toContainText("may show as damaged on the PS5");
  await picker.locator('[data-has-save="true"]').click();
  await expect(page.getByTestId("copy-user-confirm")).toContainText("Replace Ben's save of PPSA01650 with Ann's?");
  await page.getByTestId("copy-user-replace").click();
  await expect(page.getByTestId("copy-user-done")).toContainText("Start the game as Ben to load it.");
  expect(calls.copy).toEqual([{ addr: HOST, title_id: T, from_user: ANN, to_user: BEN }]);
  await page.getByRole("button", { name: "Close", exact: true }).last().click();

  // Back up now → the line says so.
  await ann.getByTestId("save-back-up-now").click();
  await expect.poll(() => calls.now.length).toBe(1);
  expect(calls.now[0]).toEqual({ addr: HOST, title_id: T, user_id: ANN, while_running: "ask" });
  await expect(ann.getByTestId("save-backup-status")).toHaveAttribute("data-backed-up", "true");

  // Restore… lists that backup as one row, with Restore to another user.
  await ann.getByTestId("save-restore-pick").click();
  const dialog = page.getByTestId("save-restore-dialog");
  await expect(dialog.getByText(/Oct 30, 2026, 9:00\sAM/)).toHaveCount(1);
  await dialog.getByTestId("save-backup-restore-to-user").click();
  await page.locator('[data-testid="copy-user-target"][data-has-save="true"]').click();
  await page.getByTestId("copy-user-replace").click();
  await expect(page.getByTestId("copy-user-done")).toContainText(/now has the backup from Oct 30, 2026, 9:00\sAM/);
  expect(calls.restoreTo).toEqual([{ addr: HOST, title_id: T, file: BACKUP, to_user: BEN, server: false }]);
});

test("Open names the save's parts and never offers the console's backup copies", async ({ page }) => {
  const { calls, handler } = mockEngine();
  await page.route((url) => url.pathname.startsWith("/api/"), handler);
  await page.goto("/saves", { waitUntil: "domcontentloaded" });
  const ann = page.getByTestId("save-row").filter({ hasText: "Ann" });
  await ann.getByRole("button", { name: "More for this save" }).click({ timeout: 30_000 });
  await page.getByTestId("save-open").click();
  const picker = page.getByTestId("save-open-picker");
  await expect(picker.getByRole("button")).toHaveCount(2);
  await expect(picker).not.toContainText("sce_bu");
  await expect(picker.getByRole("button", { name: /main save/ })).toBeVisible();
  // Picking one opens it (it did nothing before).
  await picker.getByRole("button", { name: /STARBOARD/ }).click();
  await expect.poll(() => calls.open).toEqual([`${folder(ANN)}/sdimg_STARBOARD`]);
  // Opening goes to Files at the save's mount point; back on Save data, the banner says it is open.
  await expect(page).toHaveURL(/\/files/);
  await page.getByRole("link", { name: "Save Data" }).first().click();
  await expect(page).toHaveURL(/\/saves/);
  await expect(page.locator("[data-scroll-root]:visible").getByTestId("save-open-banner")).toBeVisible();
});

test("a single-user console offers no Copy to another user", async ({ page }) => {
  const { handler } = mockEngine();
  await page.route(
    (url) => url.pathname.startsWith("/api/"),
    async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/profile/info")
        return route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, uid: ANN, users: [{ uid: ANN, uid_hex: "10000000", username: "Ann" }], slots: [] }) });
      if (url.pathname === "/api/ps5/saves/list")
        return route.fulfill({ contentType: "application/json", body: JSON.stringify({ saves: [{ title_id: T, user_id: ANN, path: folder(ANN), size: 1, mtime: 1, kind: "ps5" }] }) });
      return handler(route);
    },
  );
  await page.goto("/saves", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "More for this save" }).click({ timeout: 30_000 });
  await expect(page.getByTestId("save-share")).toBeVisible();
  await expect(page.getByTestId("save-copy-to-user")).toHaveCount(0);
  await expect(page.getByTestId("saves-copy-tip")).toHaveCount(0);
});

test("Copy to another console: pick the console, then a user there with a save of the game", async ({ page }) => {
  const { calls, handler } = mockEngine();
  await page.addInitScript((h) => {
    window.localStorage.setItem(
      "ps5upload.roster.v1",
      JSON.stringify({
        active_id: "a",
        profiles: [
          { id: "a", name: "Home", host: h },
          { id: "b", name: "Away", host: "100.64.0.2" },
        ],
      }),
    );
  }, HOST);
  await page.route((url) => url.pathname.startsWith("/api/"), handler);
  await page.goto("/saves", { waitUntil: "domcontentloaded" });
  const ann = page.getByTestId("save-row").filter({ hasText: "Ann" });
  await ann.getByRole("button", { name: "More for this save" }).click({ timeout: 30_000 });
  await page.getByTestId("save-copy-to-console").click();
  await page.getByTestId("copy-console-target").filter({ hasText: "Away" }).click();
  const targets = page.getByTestId("copy-user-target");
  await expect(targets.filter({ hasText: "Cy there" })).toBeEnabled();
  await expect(targets.filter({ hasText: "Cy there" }).getByTestId("copy-user-not-activated")).toBeVisible();
  await expect(page.getByTestId("copy-user-not-activated")).toHaveCount(1);
  await targets.filter({ hasText: "Ben there" }).click();
  await page.getByTestId("copy-user-replace").click();
  await expect
    .poll(() => calls.copyConsole)
    .toEqual([{ from: HOST, to: "100.64.0.2", from_path: folder(ANN), to_user: BEN }]);
});

// #1448: Back up now while the save's game runs asks first, and waiting for the close is picked.
for (const size of [
  { width: 1280, height: 800 },
  { width: 360, height: 740 },
]) {
  test(`Back up now of a running game's save asks before it copies (${size.width} px)`, async ({ page }) => {
    await page.setViewportSize(size);
    const { calls, handler } = mockEngine(T);
    await page.route((url) => url.pathname.startsWith("/api/"), handler);
    await page.goto("/saves", { waitUntil: "domcontentloaded" });
    const backUp = page.getByTestId("save-back-up-now").first();
    await backUp.click({ timeout: 30_000 });
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toContainText("is running");
    await expect(page.getByTestId("confirm-choice-later")).toBeChecked();
    await expect(dialog).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(size.width);
    expect(calls.now).toHaveLength(1);

    // Cancel copies nothing and leaves nothing waiting.
    await page.getByTestId("confirm-cancel").click();
    await expect(dialog).toHaveCount(0);
    expect(calls.now).toHaveLength(1);

    await backUp.click();
    await page.getByTestId("confirm-ok").click();
    await expect(page.getByTestId("save-waits-for-close")).toHaveText("Will be backed up when the game is closed");
    await expect(page.getByTestId("save-backup-status").first()).toHaveText("Not backed up yet");

    await backUp.click();
    await page.getByTestId("confirm-choice-now").check();
    await page.getByTestId("confirm-ok").click();
    await expect(page.getByTestId("save-backup-status").first()).toContainText("Backed up");
    expect(calls.now.map((c) => (c as { while_running: string }).while_running)).toEqual(["ask", "ask", "later", "ask", "now"]);
  });
}
