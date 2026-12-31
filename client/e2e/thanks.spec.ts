import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

const supporters = JSON.parse(
  readFileSync(new URL("../src/data/supporters.json", import.meta.url), "utf8"),
) as { names: string[]; anonymous: number };

// Thanks & Support: every supporter, A to Z, the anonymous ones counted, never an amount.
test("Thanks & Support lists supporters A to Z, without amounts", async ({ page }) => {
  await page.route(
    (url) => url.pathname.startsWith("/api/"),
    (route) => route.fulfill({ contentType: "application/json", body: "{}" }),
  );
  await page.goto("/thanks", { waitUntil: "domcontentloaded" });
  const thanks = page.getByTestId("thanks");
  await expect(thanks).toBeVisible({ timeout: 30_000 });
  // Everyone, in the list's order.
  await expect(page.getByTestId("thanks-names").locator("li")).toHaveText(supporters.names);
  await expect(page.getByTestId("thanks-anonymous")).toContainText(String(supporters.anonymous));
  // One star each, the anonymous too; the name under the pointer shows in the heart.
  const heart = page.getByTestId("thanks-heart");
  await expect(heart.locator(".star")).toHaveCount(supporters.names.length + supporters.anonymous);
  // In the middle of the page, with room between the words and the names.
  const [sky, h, line, names] = await Promise.all(
    ["thanks-sky", "thanks-heart", "thanks-family", "thanks-names"].map((id) => page.getByTestId(id).boundingBox()),
  );
  expect(Math.abs(h!.x + h!.width / 2 - (sky!.x + sky!.width / 2))).toBeLessThan(2);
  expect(names!.y - (line!.y + line!.height)).toBeGreaterThan(16);
  await page.getByTestId("thanks-names").locator("li").nth(4).hover();
  await expect(heart.locator(".star-heart-name")).toHaveText(supporters.names[4]!);
  await expect(page.getByTestId("thanks-family")).toBeVisible();
  await expect(thanks).not.toContainText(/\$|USD|€|\d+\.\d\d/);
  // Crypto: each coin's address, a copy button and its network.
  await page.getByTestId("thanks-coin-eth").click();
  await expect(page.getByTestId("thanks-address")).toHaveAttribute("aria-label", "0x2e787654db543B69FB011E16995C274dFAfc2286");
  await expect(page.getByTestId("thanks-network-warning")).toContainText("Ethereum");
  await page.getByTestId("thanks-coin-btc").click();
  await expect(page.getByTestId("thanks-kofi")).toBeVisible();
  // In the sidebar, right under Bug Report.
  const nav = page.getByRole("navigation").first();
  const bug = await nav.locator('a[href="/bug-report"]').boundingBox();
  const thanksLink = await nav.locator('a[href="/thanks"]').boundingBox();
  if (bug && thanksLink) expect(thanksLink.y).toBeGreaterThan(bug.y);
  if (process.env.THANKS_SHOT) {
    await page.setViewportSize({ width: 1280, height: 2000 });
    await page.screenshot({ path: process.env.THANKS_SHOT });
  }
});
