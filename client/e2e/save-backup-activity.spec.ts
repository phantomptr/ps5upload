import { expect, test, type Page } from "@playwright/test";

// A save backup the engine runs, started by the schedule or another window (#1412): the activity
// indicator and Activity & Logs › Tasks show it with its progress, and it opens Save Data's
// Backup progress. No PS5 is connected here: the backup is the engine's to tell.

const SHOTS = process.env.ACTIVITY_SHOTS_DIR;

interface Engine {
  state: "running" | "cancelled";
  cancels: string[];
}

const MIB = 1024 ** 2;

function summary(e: Engine) {
  return {
    id: "local-1",
    trigger: "auto",
    started_at: 1_000_000,
    ended_at: e.state === "running" ? 0 : 1_100_000,
    state: e.state,
    reason_code: e.state === "running" ? null : "cancelled",
    reason: null,
    total: 113,
    verified: 31,
    failed: 0,
    skipped: 0,
    left: 82,
    read_failed: 0,
    bytes_total: 13_000 * MIB,
    bytes_done: 3_900 * MIB,
    first_error: null,
    places: { local: { verified: 31, failed: 0, skipped: 0, left: 82, first_error: null } },
  };
}

function items() {
  return Array.from({ length: 12 }, (_, i) => ({
    id: `s${i}`,
    host: "192.168.1.100",
    kind: "ps5",
    title_id: `PPSA${String(10000 + i)}`,
    user_id: 0x10000000,
    path: `/user/home/10000000/savedata_prospero/PPSA${10000 + i}`,
    size: 8 * MIB,
    mtime: 1,
    step: i < 4 ? "verified" : "waiting",
    error: null,
    tries: 1,
    dests: { local: { step: i < 4 ? "verified" : i === 4 ? "copying" : "waiting", error: null, file: null, tries: 1, pct: i === 4 ? 40 : null } },
  }));
}

async function open(page: Page, path: string): Promise<Engine> {
  const e: Engine = { state: "running", cancels: [] };
  await page.addInitScript(() => window.localStorage.setItem("ps5upload.host", "192.168.1.100"));
  await page.route(
    (u) => u.pathname.startsWith("/api/"),
    (route) => {
      const url = new URL(route.request().url());
      const json = (b: unknown, status = 200) =>
        route.fulfill({ status, contentType: "application/json", body: JSON.stringify(b) });
      switch (url.pathname) {
        case "/api/version":
          return json({ version: "14.0.17", caps: {} });
        case "/api/save-backup/runs/now":
          return json({ share: null, local: summary(e), now: 1_060_000 });
        case "/api/save-backup/runs":
          return json({ run: { ...summary(e), which: "local", updated_at: 1_060_000, items: items(), unreached: {} }, summary: summary(e), history: [summary(e)], now: 1_060_000 });
        case "/api/save-backup/runs/cancel":
          e.cancels.push(route.request().postData() ?? "");
          e.state = "cancelled";
          return json({ cancelled: true });
        default:
          return json({ error: "down" }, 503);
      }
    },
  );
  await page.goto(path, { waitUntil: "domcontentloaded" });
  await page.locator("#main").waitFor();
  return e;
}

for (const size of [
  { name: "desktop", width: 1280, height: 800 },
  { name: "phone", width: 390, height: 844 },
]) {
  test(`${size.name}: a running backup shows in the indicator and opens Backup progress`, async ({ page }) => {
    await page.setViewportSize(size);
    const e = await open(page, "/connection");
    const toggle = page.locator("[data-activity-toggle]:visible");
    await expect(toggle).toContainText("Automatic save backup");
    await expect(toggle).toContainText("30%");
    await toggle.click();
    const row = page.getByTestId("activity-running-row");
    await expect(row).toContainText("31 of 113 saves · This computer");
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/save-backup-panel-${size.name}.png` });
    await row.getByTitle("Open its screen").click();
    const view = page.getByTestId("backup-progress-local");
    await expect(view).toContainText("31 of 113 saves");
    // The address keeps no trace of it: the next start opens Save Data, not this window.
    await expect(page).toHaveURL(/\/saves$/);
    // Its text keeps clear of the window's edges (#1413).
    const panel = (await page.getByRole("dialog").boundingBox())!;
    const text = (await view.boundingBox())!;
    expect(text.x - panel.x).toBeGreaterThanOrEqual(16);
    expect(panel.x + panel.width - (text.x + text.width)).toBeGreaterThanOrEqual(16);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/save-backup-progress-${size.name}.png` });

    await page.getByRole("dialog").getByRole("button", { name: "Cancel backup" }).click();
    await expect.poll(() => e.cancels).toEqual(['{"which":"local"}']);
    await page.keyboard.press("Escape");
    await expect(view).toBeHidden();
    await expect(page.getByTestId("activity-primary-label")).toHaveCount(0);
  });
}

test("Activity & Logs › Tasks lists it, with the way to its progress", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await open(page, "/tasks");
  await expect(page.getByText("No activity yet")).toHaveCount(0);
  await expect(page.getByText("31 of 113 saves · This computer")).toBeVisible();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/save-backup-tasks.png` });
  await page.getByTestId("task-backup-progress").click();
  await expect(page.getByTestId("backup-progress-local")).toBeVisible();
});
