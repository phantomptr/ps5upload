import { expect, test } from "@playwright/test";
import { routeEngine, seedConsole } from "./fixtures/engine";

// Activity & Logs › Stats › Play time, on a mocked engine: everything ever, a year only partly known
// says since when, and the card is saved as a picture of its own size.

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
