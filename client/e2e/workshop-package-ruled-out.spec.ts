// Workshop ②: the mark is on the package, and moves only when the check rules it out. A package
// the PS5 can't start is made only after a question, and what a PS4 add-on forces is not
// remembered for the next game.
import { expect, test, type Page } from "@playwright/test";

const GIB = 2 ** 30;
const inspection = (source: string) => ({
  source: `folder ${source}`,
  files: 3,
  bytes: (source.endsWith("Huge") ? 540 : 3) * GIB,
  content_id: "UP9000-PPSA01234_00-GAME000000000000",
  title: source.split("/").pop(),
  planned_size: (source.endsWith("Huge") ? 541 : 3) * GIB,
  output_free: 2 ** 42,
  checks: [{ name: "eboot.bin", ok: true, detail: "ok" }],
  ...(source.endsWith("Addon") ? { ps4_game: true, ps4_kind: "addon" } : {}),
});

async function open(page: Page) {
  await page.setViewportSize({ width: 1400, height: 1400 });
  const builds: unknown[] = [];
  await page.addInitScript(() => window.localStorage.setItem("ps5upload.convert.compression", "stored"));
  await page.route(
    (u) => u.pathname.startsWith("/api/"),
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      const json = (body: unknown, status = 200) =>
        route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
      if (path === "/api/fpkg/inspect")
        return json(inspection(String((route.request().postDataJSON() as { source: string }).source)));
      if (path === "/api/fpkg/build") {
        builds.push(route.request().postDataJSON());
        return json({ job_id: "job-1" });
      }
      return json({ error: "down" }, 503);
    },
  );
  await page.goto("/workshop");
  const main = page.getByRole("main");
  await expect(main.getByText("① Game")).toBeVisible({ timeout: 30_000 });
  const pick = async (path: string) => {
    await main.locator("#fpkg-source").fill(path);
    await main.locator("#fpkg-source").blur();
  };
  const tile = (name: RegExp) => main.getByTestId("make-choice").getByRole("radio", { name });
  return { main, builds, pick, tile };
}

test("a package too big for the PS5: the image is marked, and Convert asks first", async ({ page }) => {
  const { main, builds, pick, tile } = await open(page);
  await pick("/games/Small");
  await expect(tile(/fake package/)).toContainText("Recommended");
  await pick("/games/Huge");
  await expect(main.getByTestId("package-fit")).toContainText("Too big for the PS5");
  await expect(tile(/game image/)).toContainText("Recommended");
  await expect(tile(/fake package/)).not.toContainText("Recommended");

  const convert = main.getByRole("button", { name: /^Convert/ }).first();
  await convert.click();
  const ask = page.getByRole("dialog").or(page.getByRole("alertdialog"));
  await expect(ask).toContainText("can't start");
  await ask.getByRole("button", { name: "Cancel" }).click();
  expect(builds).toHaveLength(0);

  await main.getByTestId("make-image-instead").click();
  await expect(tile(/game image/)).toHaveAttribute("aria-checked", "true");
});

test("a PS4 add-on is made a folder, and the next game is a package again", async ({ page }) => {
  const { pick, tile } = await open(page);
  await pick("/games/Addon");
  await expect(tile(/game folder/)).toHaveAttribute("aria-checked", "true");
  await expect(tile(/game folder/)).toContainText("Recommended");
  await expect(tile(/fake package/)).toBeDisabled();
  await expect(tile(/game image/)).toBeDisabled();
  await pick("/games/Small");
  await expect(tile(/fake package/)).toHaveAttribute("aria-checked", "true");
  expect(await page.evaluate(() => window.localStorage.getItem("ps5upload.convert.make"))).toBeNull();
});
