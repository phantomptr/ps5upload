import { expect, test, type Page } from "@playwright/test";

// A backup made on one PS5 restored to another while the first is off (#1101): from the PS5 it goes
// to, and from the list of the one that is off.

const LIVING = "192.168.1.100";
const BEDROOM = "192.168.1.101";
const T = "PPSA01650";
const OLD = 0x10000000; // the user on the living-room PS5
const ANN = 0x20000000; // the user on the bedroom PS5
const FILE = `${T}_user10000000_2026-12-28_120000.zip`;
const IDS = { [LIVING]: "A0B1C2D3E4F5", [BEDROOM]: "F5E4D3C2B1A0" };

async function open(page: Page, host: string) {
  const sent: unknown[] = [];
  await page.addInitScript(
    ([h, a, b]) => {
      window.localStorage.setItem("ps5upload.host", h);
      window.localStorage.setItem(
        "ps5upload.roster.v1",
        JSON.stringify({
          profiles: [
            { id: "a", name: "Living room", host: a },
            { id: "b", name: "Bedroom", host: b },
          ],
          active_id: h === a ? "a" : "b",
        }),
      );
    },
    [host, LIVING, BEDROOM],
  );
  await page.route(
    (url) => url.pathname.startsWith("/api/"),
    (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const json = (b: unknown, status = 200) =>
        route.fulfill({ status, contentType: "application/json", body: JSON.stringify(b) });
      const users = [{ uid: ANN, uid_hex: "20000000", username: "Ann" }];
      const saves = [
        { title_id: T, user_id: ANN, path: `/user/home/20000000/savedata_prospero/${T}`, size: 8192, mtime: 1761700000, kind: "ps5" },
      ];
      const backup = { file: FILE, title_id: T, user_id: OLD, stamp: "2026-12-28_120000", size: 2048, made_on: IDS[LIVING] };
      const off = (url.searchParams.get("addr") ?? "").startsWith(LIVING);
      switch (url.pathname) {
        case "/api/version":
          return json({ version: "14.0.17", caps: {} });
        case "/api/ps5/status":
          return off ? json({ error: "the PS5 isn't answering" }, 502) : json({ ok: true });
        case "/api/profile/info":
          return json({ ok: true, uid: ANN, uid_hex: "20000000", username: "Ann", users, slots: [] });
        case "/api/ps5/saves/list":
          return json({ saves });
        case "/api/save-backup":
          return json({
            settings: { enabled: true, dir: "/backups", keep: 5, hosts: [], skipped_hosts: [] },
            status: { running: false, last_at: 0, backed_up: 0, failed: 0, last_error: null },
          });
        case "/api/save-backup/server":
          return json({
            settings: { mode: "off", target: "", every_hours: 24, keep: 5, hosts: [], users: [] },
            status: { running: false, last_at: 0, last_trigger: "", backed_up: 0, verified: 0, failed: 0, last_error: null, last_verified: null, last_check_at: 0 },
            next_at: null,
          });
        case "/api/save-backup/latest":
          return json({ latest: [{ title_id: T, user_id: OLD, stamp: backup.stamp, made_on: IDS[LIVING] }], busy: [] });
        case "/api/save-backup/list":
          return json({ backups: [backup] });
        case "/api/save-backup/server/list":
          return json({ backups: [] });
        case "/api/save-backup/consoles":
          return json({
            here: IDS[url.searchParams.get("addr") as keyof typeof IDS] ?? null,
            consoles: Object.entries(IDS).map(([addr, id]) => ({ addr, id })),
          });
        case "/api/save-backup/copy-console/targets":
          return json({ saves, users });
        case "/api/save-backup/restore-to-console":
          sent.push(req.postDataJSON());
          return sent.length === 1
            ? json({ error: "this PS5 can't open the backup. The saves on this PS5 were not touched." }, 502)
            : json({ ok: true, from: FILE, to: saves[0].path, parts: ["sdimg_sce_sdmemory"] });
        case "/api/save-backup/switch":
        case "/api/save-backup/ps2":
          return json({ running: null, saves: [] });
        default:
          return json({});
      }
    },
  );
  await page.goto("/saves", { waitUntil: "domcontentloaded" });
  return sent;
}

const WANT = { addr: BEDROOM, title_id: T, file: FILE, to_user: ANN, server: false };

for (const [name, width, height] of [["desktop", 1280, 900], ["phone", 390, 844]] as const) {
  test(`the PS5 it goes to: the backup names its PS5 and becomes the picked user's (${name})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const sent = await open(page, BEDROOM);
    await page.getByTestId("save-restore-pick").first().click({ timeout: 30_000 });
    const box = page.getByTestId("save-restore-dialog");
    await expect(box.getByTestId("save-backup-from-console")).toHaveText("From Living room");
    await expect(box.getByTestId("save-backup-gone-user")).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath("list.png") });
    await box.getByTestId("save-backup-restore-here").click();
    await page.getByTestId("copy-user-target").filter({ hasText: "Ann" }).click();
    await expect(page.getByTestId("copy-user-note")).toContainText("we haven't tried that");
    expect(sent).toEqual([]);
    await page.screenshot({ path: test.info().outputPath("confirm.png") });
    await page.getByTestId("copy-user-replace").click();
    // Refused by the PS5: said in its words, and it can be tried again.
    await expect(page.getByTestId("copy-user-failed")).toContainText("were not touched");
    await page.getByTestId("copy-user-failed").getByRole("button", { name: "Back" }).click();
    await page.getByTestId("copy-user-target").click();
    await page.getByTestId("copy-user-replace").click();
    await expect(page.getByTestId("copy-user-done")).toContainText("Start the game as Ann");
    expect(sent).toEqual([WANT, WANT]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });

  test(`the PS5 it is from is off: the backup goes to another one (${name})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const sent = await open(page, LIVING);
    const box = page.getByTestId("saves-offline");
    await expect(box).toBeVisible({ timeout: 30_000 });
    await box.getByRole("button", { name: /PPSA01650/ }).click();
    await expect(box.getByTestId("game-backup-versions")).toContainText("From Living room");
    await page.screenshot({ path: test.info().outputPath("offline.png") });
    await box.getByTestId("backup-restore-to-console").click();
    // Only the others: the PS5 looked at is the one that is off.
    await expect(page.getByTestId("copy-console-target")).toHaveCount(1);
    await page.getByTestId("copy-console-target").filter({ hasText: "Bedroom" }).click();
    await page.getByTestId("copy-user-target").filter({ hasText: "Ann" }).click();
    await expect(page.getByTestId("copy-user-confirm")).toContainText("current save is backed up first");
    await page.getByTestId("copy-user-replace").click();
    await expect(page.getByTestId("copy-user-failed")).toBeVisible();
    expect(sent).toEqual([WANT]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}
