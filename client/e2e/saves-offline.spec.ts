import { expect, test } from "@playwright/test";

// Save Data with the PS5 off: what is backed up still shows, with its versions, on a desktop and a
// phone. Nothing of it needs the console.

const USER = 0x1ea2f4d9;
const file = (stamp: string) => ({ file: `PPSA01234_user1ea2f4d9_${stamp}.zip`, title_id: "PPSA01234", user_id: USER, stamp, size: 5_000_000 });

for (const [name, width, height] of [["desktop", 1280, 900], ["phone", 390, 844]] as const) {
  test(`Save Data lists the backups with no PS5 connected (${name})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.addInitScript(() => window.localStorage.setItem("ps5upload.host", "192.168.1.100"));
    await page.route(
      (url) => url.pathname.startsWith("/api/"),
      (route) => {
        const url = new URL(route.request().url());
        const json = (b: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(b) });
        switch (url.pathname) {
          case "/api/version":
            return json({ version: "13.1.39", caps: {} });
          case "/api/ps5/status":
            return json({ error: "the PS5 isn't answering" }, 502);
          case "/api/save-backup/latest":
            return json({ latest: [{ title_id: "PPSA01234", user_id: USER, stamp: "2026-12-01_101500" }], busy: [] });
          case "/api/save-backup/list":
            return json({ backups: [file("2026-11-30_101500")] });
          case "/api/save-backup/server/list":
            return json({ backups: [file("2026-12-01_101500")] });
          default:
            return json({});
        }
      },
    );
    await page.goto("/saves", { waitUntil: "domcontentloaded" });
    const box = page.getByTestId("saves-offline");
    await expect(box).toBeVisible({ timeout: 30_000 });
    await box.getByRole("button", { name: /PPSA01234/ }).click();
    await expect(box.getByText("On the server")).toHaveCount(1);
    await expect(box.getByText(/4\.77 MiB/)).toHaveCount(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath("offline.png") });
  });
}
