import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";

// The pages a browser opens on their own (the website's Rooms page, the guest page) are ordinary
// documents: on a phone everything on them can be scrolled to. They share the app's stylesheet,
// whose page is one window high and never scrolls itself; with that, the Rooms page was cut off
// at the first screen, the first card's buttons under the browser's bottom bar and no way down.
// The committed builds are loaded (site/rooms/index.html, the engine's join_page.html), the hub
// answered here.

const SITE = "https://ps5upload.phantomptr.com";
const HUB = "https://hub.phantomptr.com";
const INVITE = "00112233445566778899aabbccddeeff";

const built = (rel: string) => readFile(new URL(`../../${rel}`, import.meta.url), "utf8");

const room = (i: number) => ({
  room: `${String.fromCharCode(65 + i)}`.repeat(22),
  name: `Room ${i + 1}`,
  host: `Host ${i + 1}`,
  tag: `t${i}`,
  game: { title: `Game ${i + 1}`, id: null },
  proto: 2,
  ver: "13.0.7",
  slots: [1, 4],
  pw: false,
  lang: "en",
  region: "na-west",
  age_s: 60,
});

/** The Rooms page as the website serves it, its hub answering with `answer`. */
async function serveRooms(page: Page, answer: { status: number; body?: unknown }) {
  const html = await built("site/rooms/index.html");
  await page.route(`${SITE}/**`, (route) =>
    new URL(route.request().url()).pathname === "/rooms/" ? route.fulfill({ contentType: "text/html", body: html }) : route.fulfill({ status: 404, body: "" }),
  );
  let asks = 0;
  await page.route(`${HUB}/**`, (route) => {
    asks++;
    return route.fulfill({
      status: answer.status,
      headers: { "content-type": "application/json", "access-control-allow-origin": SITE, "cache-control": "no-store" },
      body: answer.body === undefined ? "" : JSON.stringify(answer.body),
    });
  });
  return () => asks;
}

test("the website's Rooms page scrolls on a phone: the last room's button can be reached", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 664 });
  await serveRooms(page, { status: 200, body: { you: {}, proto: { min: 2, latest: 2 }, rooms: Array.from({ length: 8 }, (_, i) => room(i)), next: null } });
  await page.goto(`${SITE}/rooms/`, { waitUntil: "domcontentloaded" });
  const cards = page.getByTestId("room-card");
  await expect(cards).toHaveCount(8, { timeout: 30_000 });
  // More than one screen of rooms, and the document is what scrolls.
  const last = cards.last().getByTestId("room-card-action");
  await expect(last).not.toBeInViewport();
  await page.mouse.wheel(0, 20_000);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(200);
  await expect(last).toBeInViewport({ ratio: 1 });
  // The very end of the page too (the rules link and the small print under the list).
  await expect(page.getByTestId("rooms-legal")).toBeInViewport({ ratio: 1 });
  // Nothing sticks out sideways.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // Its button works: the notice first, then the ways in, on a sheet that holds the page still.
  await last.click();
  await page.getByTestId("room-notice-accept").click();
  await expect(page.getByTestId("rooms-ways")).toBeVisible();
  await expect(page.getByTestId("rooms-join-app")).toBeInViewport({ ratio: 1 });
  const at = await page.evaluate(() => window.scrollY);
  await page.mouse.wheel(0, -20_000);
  await page.waitForTimeout(200);
  expect(await page.evaluate(() => window.scrollY)).toBe(at);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("rooms-ways")).toBeHidden();
  await page.mouse.wheel(0, -20_000);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
});

for (const [status, why, code] of [
  [503, "server", "http 503"],
  [403, "refused", "http 403"],
] as const) {
  test(`the Rooms page says why it has no list: ${code}`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 664 });
    const asks = await serveRooms(page, { status, body: {} });
    await page.goto(`${SITE}/rooms/`, { waitUntil: "domcontentloaded" });
    const miss = page.getByTestId("rooms-miss");
    await expect(miss).toHaveAttribute("data-fail", why, { timeout: 30_000 });
    await expect(page.getByTestId("rooms-miss-code")).toHaveText(code);
    await expect(miss.getByRole("button")).toBeVisible();
    // A failing service is asked again quietly before anything is said; a refusal is final.
    expect(asks()).toBe(status === 503 ? 3 : 1);
  });
}

for (const size of [
  { width: 320, height: 480 },
  { width: 568, height: 320 },
]) {
  test(`the guest page's first steps fit a ${size.width}x${size.height} screen: every control can be reached`, async ({ page }) => {
    await page.setViewportSize(size);
    const html = await built("engine/crates/ps5upload-engine/src/join_page.html");
    await page.route("**/join", (route) => route.fulfill({ contentType: "text/html", body: html }));
    await page.goto(`/join#i=${INVITE}&n=Ann`, { waitUntil: "domcontentloaded" });
    const reach = async (id: string) => {
      const el = page.getByTestId(id);
      await el.scrollIntoViewIfNeeded();
      await expect(el).toBeInViewport({ ratio: 1 });
    };
    // "Open in the app?": both answers.
    await expect(page.getByTestId("open-in-gate")).toBeVisible({ timeout: 30_000 });
    await reach("open-in-app");
    await reach("open-in-browser");
    await page.getByTestId("open-in-browser").click();
    // The name step: its top, its button and the small print under it.
    await expect(page.getByTestId("join-name-step")).toBeVisible();
    await reach("join-legal");
    await reach("join-go");
    await reach("join-name");
    await page.mouse.wheel(0, -20_000);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
    await expect(page.getByRole("heading", { level: 1 })).toBeInViewport({ ratio: 1 });
  });
}
