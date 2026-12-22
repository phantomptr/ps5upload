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
