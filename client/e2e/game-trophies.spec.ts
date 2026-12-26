import { expect, test, type Page } from "@playwright/test";

// The game page's trophies: shown for a PS5 game installed on the connected PS5, a hidden one kept
// back until asked for, nothing sideways on a phone, and no card when the game has none.

const ID = "PPSA01234";
const HOST = "192.168.1.100";
const t = (id: string, grade: string, name: string, earned: number | null, hidden = false) => ({
  id, grade, name, detail: `How to get ${name}`, hidden, earned: earned !== null, earned_at: earned,
});
const trophies = {
  users: ["1234abcd", "5678abcd"],
  user: "1234abcd",
  sets: [
    {
      set: "NPWR41319_00",
      name: "Astro",
      earned: 2,
      progress_known: true,
      trophies: [
        t("0000", "platinum", "Everything there is", null),
        t("0001", "gold", "A very long trophy name that has to break into lines on a narrow phone", 1_766_000_000),
        t("0002", "silver", "The secret ending", null, true),
        t("0003", "bronze", "First steps", 1_760_000_000),
        t("0004", "bronze", "Second steps", null),
        t("0005", "bronze", "Third steps", null),
        t("0006", "bronze", "Fourth steps", null),
      ],
    },
  ],
};

async function fakeEngine(page: Page, answer: unknown) {
  await page.addInitScript((host) => {
    window.localStorage.setItem("ps5upload.host", host);
    window.localStorage.setItem(
      "ps5upload.roster.v1",
      JSON.stringify({ profiles: [{ id: "pro", name: "Pro", host }], active_id: "pro" }),
    );
  }, HOST);
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  await page.route(
    (u) => u.pathname.startsWith("/api/"),
    (route) => {
      const url = new URL(route.request().url());
      const json = (body: unknown, status = 200) =>
        route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
      if (url.pathname === "/api/ps5/status")
        return json({ command_count: 1, instance_id: 1, prior_instance: "clean", version: "14.0.0" });
      if (url.pathname === "/api/ps5/trophies") return json(answer);
      if (url.pathname === "/api/ps5/trophies/icon") return route.fulfill({ contentType: "image/png", body: png });
      if (url.pathname === `/api/games/${ID}`)
        return json({
          title_id: ID,
          title: "Astro",
          platform: "PS5",
          cover: null,
          copies: [],
          consoles: [{ host: HOST, read_at: Math.floor(Date.now() / 1000), installed: true, version: "01.002", dlc_missing: [] }],
        });
      return json({ error: "down" }, 503);
    },
  );
}

test("a game's trophies: counted, the last earned first, a hidden one only when asked for", async ({ page }) => {
  await fakeEngine(page, trophies);
  await page.goto(`/games/${ID}`, { waitUntil: "domcontentloaded" });
  const card = page.getByTestId("trophies-card");
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card.getByTestId("trophy-count")).toHaveText("2 of 7 earned");
  await expect(card.getByTestId("trophy")).toHaveCount(5);
  await expect(card.getByTestId("trophy").first()).toContainText("A very long trophy name");
  await expect(card).not.toContainText("The secret ending");
  await card.getByRole("button", { name: "Show it anyway" }).click();
  await expect(card).toContainText("The secret ending");
  await card.getByTestId("trophies-all").click();
  await expect(card.getByTestId("trophy")).toHaveCount(7);

  const asked = page.waitForRequest((r) => r.url().includes("/api/ps5/trophies?") && r.url().includes("user=5678abcd"));
  await card.getByRole("combobox", { name: "Whose trophies" }).selectOption("5678abcd");
  await asked;
});

test("the trophies fit a phone", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await fakeEngine(page, trophies);
  await page.goto(`/games/${ID}`, { waitUntil: "domcontentloaded" });
  const card = page.getByTestId("trophies-card");
  await card.scrollIntoViewIfNeeded({ timeout: 30_000 });
  const box = (await card.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(360);
  expect(await card.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
  if (process.env.SHOT) await card.screenshot({ path: `${process.env.SHOT}/trophies-phone.png` });
});

test("no card for a game without trophies", async ({ page }) => {
  await fakeEngine(page, { sets: [], users: [], user: null });
  const asked = page.waitForResponse((r) => r.url().includes("/api/ps5/trophies?"));
  await page.goto(`/games/${ID}`, { waitUntil: "domcontentloaded" });
  await asked;
  await expect(page.getByTestId("game-consoles")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("trophies-card")).toHaveCount(0);
});
