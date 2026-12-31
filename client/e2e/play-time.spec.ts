import { expect, test } from "@playwright/test";
import { routeEngine, seedConsole } from "./fixtures/engine";

// Activity & Logs › Stats › Play time, on a mocked engine: everything ever, a year only partly known
// says since when, and the card is saved as a picture of its own size. A year counted from the
// PS5's own sessions can be one user's (#1433).

test("the play time card shows the most played games and saves as a picture", async ({ page }) => {
  await seedConsole(page);
  const asked: string[] = [];
  await routeEngine(page, (path, req) => {
    if (path !== "/api/play-history") return {};
    const q = new URL(req.url()).searchParams;
    asked.push(q.get("from") ?? "all");
    return {
      titles: [
        { title_id: "PPSA00001", name: "A long adventure", secs: 360_000, since_secs: 3_600 },
        { title_id: "PPSA00002", name: "Kart night", secs: 90_000, since_secs: 7_200 },
        { title_id: "PPSA00003", name: "Block builder", secs: 40_000, since_secs: 0 },
      ],
      ...(q.get("from") ? { since: Date.UTC(new Date().getFullYear(), 11, 22) / 1000, whole: false } : {}),
    };
  });
  await page.goto("/tasks?tab=tasks&view=stats", { waitUntil: "domcontentloaded" });
  const card = page.getByTestId("play-time-card");
  await expect(card).toContainText("136 h", { timeout: 30_000 });
  await expect(card.locator("li").first()).toContainText("A long adventure");
  await card.screenshot({ path: "../output/playwright/play-time.png" });

  const year = String(new Date().getFullYear());
  await page.getByTestId("play-time").getByRole("radio", { name: year }).click();
  await expect(card).toContainText(`My ${year} on PS5`);
  await expect(card.locator("li").first()).toContainText("Kart night");
  await expect(card).toContainText("Dec 22");
  expect(asked).toContain("all");
  expect(asked.some((a) => a !== "all")).toBe(true);

  const download = page.waitForEvent("download");
  await page.getByTestId("play-time-save").click();
  const file = await download;
  expect(file.suggestedFilename()).toBe(`ps5-play-time-${year}.png`);
  await file.saveAs("../output/playwright/play-time-saved.png");
});

test("a year is counted from the PS5's own sessions: since when, with gaps, and for one user", async ({ page }) => {
  await seedConsole(page);
  const year = new Date().getFullYear();
  let gaps = false;
  const asked: URLSearchParams[] = [];
  let profiles = 0;
  await routeEngine(page, (path, req) => {
    // The PS5 names one of the two users its sessions have; the other is gone from it.
    if (path === "/api/profile/info") {
      profiles++;
      return { ok: true, uid: 11, uid_hex: "0x0000000B", username: "Ann", users: [{ uid: 11, uid_hex: "0x0000000B", username: "Ann" }], slots: [] };
    }
    if (path !== "/api/play-history") return {};
    const titles = [
      { title_id: "PPSA00001", name: "A long adventure", secs: 360_000, since_secs: 108_000 },
      { title_id: "PPSA00002", name: "Kart night", secs: 90_000, since_secs: 36_000 },
      // Removed from the PS5 since: only its sessions still know it.
      { title_id: "PPSA00009", name: "Block builder", secs: 0, total_secs: 0, since_secs: 7_200 },
    ];
    const q = new URL(req.url()).searchParams;
    if (!q.get("from")) return { titles, users: [] };
    asked.push(q);
    return {
      titles,
      by: "sessions",
      // Noon UTC: 11 September wherever this runs.
      since: Date.UTC(year, 8, 11, 12) / 1000,
      whole: false,
      gaps,
      users: [
        { id: 11, secs: { PPSA00001: 108_000, PPSA00002: 7_200 } },
        { id: 0x1eadbeef, secs: { PPSA00002: 36_000, PPSA00009: 7_200 } },
      ],
    };
  });
  await page.goto("/tasks?tab=tasks&view=stats", { waitUntil: "domcontentloaded" });
  const card = page.getByTestId("play-time-card");
  const who = page.getByTestId("play-time-user");
  await expect(card).toContainText("125 h", { timeout: 30_000 });
  // A PS5's totals do not say who played: all time has nobody to pick.
  await expect(who).toHaveCount(0);

  await page.getByTestId("play-time").getByRole("radio", { name: String(year) }).click();
  await expect(card).toContainText(`My ${year} on PS5`);
  // The year by its days, and by the moments it begins and ends here; who played is never asked.
  expect(Object.fromEntries(asked[0])).toEqual({
    addr: "192.168.1.100",
    from: String(Date.UTC(year, 0, 1) / 1000),
    from_local: String(new Date(year, 0, 1).getTime() / 1000),
  });
  await expect(card).toContainText("42 h");
  await expect(card).toContainText(`Games played: 3 · since Sep 11, ${year}`);
  await expect(card).not.toContainText("with gaps");
  await expect(card.locator("li").last()).toContainText("Block builder");
  await expect(who).toHaveAccessibleName("Whose play time");
  await expect(who.locator("option")).toHaveText(["All users", "Ann", "Other user (1eadbeef)"]);

  await who.selectOption({ label: "Ann" });
  await expect(card).toContainText("32 h");
  await expect(card.locator("li")).toHaveCount(2);
  await expect(card).toContainText(`Games played: 2 · since Sep 11, ${year}`);
  await expect(card).not.toContainText("Ann");
  await page.getByTestId("play-time").screenshot({ path: "../output/playwright/play-time-year-user.png" });
  // On a phone the choices wrap under the heading; none is pushed off the screen.
  await page.setViewportSize({ width: 360, height: 800 });
  const box = (await who.boundingBox())!;
  expect(box.x >= 0 && box.x + box.width <= 360).toBe(true);
  await page.getByTestId("play-time").screenshot({ path: "../output/playwright/play-time-year-user-phone.png" });
  await page.setViewportSize({ width: 1280, height: 720 });
  await who.selectOption({ label: "Other user (1eadbeef)" });
  await expect(card).toContainText("12 h");
  await expect(card.locator("li").first()).toContainText("Kart night");

  // The saved picture is the card, with since when on it.
  const download = page.waitForEvent("download");
  await page.getByTestId("play-time-save").click();
  expect((await download).suggestedFilename()).toBe(`ps5-play-time-${year}.png`);

  // Sessions the PS5 had dropped before they were read: the card says that some may be missing.
  gaps = true;
  await page.getByTestId("play-time").getByRole("radio", { name: "All time" }).click();
  await expect(card).toContainText("125 h");
  await page.getByTestId("play-time").getByRole("radio", { name: String(year) }).click();
  await expect(card).toContainText(`Games played: 2 · since Sep 11, ${year}, with gaps`);
  // The users' names were asked of the PS5 once, and only when there was somebody to pick.
  expect(profiles).toBe(1);
});

test("a year nothing is known of says why, without a card", async ({ page }) => {
  await seedConsole(page);
  const year = new Date().getFullYear();
  await routeEngine(page, (path) =>
    path === "/api/play-history"
      ? { titles: [{ title_id: "PPSA00001", name: "A long adventure", secs: 360_000, since_secs: null }], since: null, by: null, users: [] }
      : {},
  );
  await page.goto("/tasks?tab=tasks&view=stats", { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("play-time-card")).toContainText("100 h", { timeout: 30_000 });
  await page.getByTestId("play-time").getByRole("radio", { name: String(year) }).click();
  await expect(page.getByTestId("play-time")).toContainText(
    `Nothing recorded for ${year} yet. The PS5's own log has no finished game sessions of that year that PS5Upload could read, so it counts from today on.`,
  );
  await expect(page.getByTestId("play-time-card")).toHaveCount(0);
  await expect(page.getByTestId("play-time-save")).toBeDisabled();
});

test("a reinstalled game shows its hours from before, and its play time can be set and put back", async ({ page }) => {
  const id = "PPSA01234";
  const title = { title_id: id, name: "Astro", secs: 3_600, total_secs: 363_600, chosen: false };
  const sets: unknown[] = [];
  await seedConsole(page);
  await routeEngine(page, (path, req) => {
    if (path === "/api/ps5/status") return { command_count: 1, instance_id: 1, prior_instance: "clean", version: "14.0.0" };
    if (path === "/api/play-history") return { kept: true, titles: [title] };
    if (path === "/api/play-history/total") {
      const body = req.postDataJSON() as { secs: number | null };
      sets.push(body);
      Object.assign(title, { total_secs: body.secs ?? title.secs, chosen: true });
      return title;
    }
    if (path === `/api/games/${id}`)
      return { title_id: id, title: "Astro", platform: "PS5", cover: null, copies: [], consoles: [] };
    return {};
  });
  await page.goto(`/games/${id}`, { waitUntil: "domcontentloaded" });
  const played = page.getByTestId("game-played");
  await expect(played).toContainText("Played 101h 0m · 1h 0m by the console's own count", { timeout: 30_000 });

  await page.getByTestId("game-played-edit").click();
  const edit = page.getByTestId("play-time-edit");
  await expect(edit.getByLabel("Hours")).toHaveValue("101");
  await edit.getByLabel("Minutes").fill("75");
  await expect(edit.getByRole("button", { name: "Save" })).toBeDisabled();
  await edit.getByLabel("Hours").fill("250");
  await edit.getByLabel("Minutes").fill("30");
  await page.screenshot({ path: "../output/playwright/play-time-edit.png" });
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(edit).toBeHidden();
  await expect(played).toContainText("Played 250h 30m · 1h 0m by the console's own count");

  await page.getByTestId("game-played-edit").click();
  await edit.getByRole("button", { name: "Use what the PS5 says (1h 0m)" }).click();
  await expect(played).toContainText("Played 1h 0m");
  await expect(played).not.toContainText("console's own count");
  expect(sets).toEqual([
    { addr: "192.168.1.100", title_id: id, secs: 901_800 },
    { addr: "192.168.1.100", title_id: id, secs: null },
  ]);
});
