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
    // The list asks only: the page's rooms-server status pill asks /rooms/status on its own.
    if (new URL(route.request().url()).pathname !== "/rooms/status") asks++;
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

// Blur codes as a host's engine makes them (engine room_art.rs pins the same ones): a red to
// blue cover and a flat (200, 30, 40) one.
const ART = { AAAAAAAAAA: "AUmQpiLXZ4yXd2abdpmZKHKIiH6J6IiJ", "BBBBBBBB-_": "AVJo1ACIiIiIiIiIiIiIiIiIiIiIiIiI" };

/** The Rooms page with a hub that lists three rooms (two with a cover, one of them a code that is
 *  no code) and answers the cover lookup with `art` (a status: the hub has no lookup). */
async function serveRoomsWithArt(page: Page, art: Record<string, string> | number) {
  const html = await built("site/rooms/index.html");
  await page.route(`${SITE}/**`, (route) =>
    new URL(route.request().url()).pathname === "/rooms/" ? route.fulfill({ contentType: "text/html", body: html }) : route.fulfill({ status: 404, body: "" }),
  );
  const asked = { list: 0, art: [] as string[] };
  const headers = { "content-type": "application/json", "access-control-allow-origin": SITE, "cache-control": "no-store" };
  const rooms = [
    { ...room(0), art: "AAAAAAAAAA" },
    { ...room(1), art: "BBBBBBBB-_" },
    { ...room(2), art: "CCCCCCCCCC" },
    room(3),
  ];
  await page.route(`${HUB}/**`, (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === "/rooms/art") {
      asked.art.push(u.search);
      if (typeof art === "number") return route.fulfill({ status: art, headers, body: "" });
      return route.fulfill({ status: 200, headers, body: JSON.stringify({ art }) });
    }
    asked.list++;
    return route.fulfill({ status: 200, headers, body: JSON.stringify({ you: {}, proto: { min: 2, latest: 2 }, rooms, next: null }) });
  });
  return asked;
}

test("a room's card shows its game's cover as a blur, drawn on this device from the host's code", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  // The third room's code is not a code: nothing of it may reach the page.
  const asked = await serveRoomsWithArt(page, { ...ART, CCCCCCCCCC: "<svg/onload=alert(1)>" });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(`${SITE}/rooms/`, { waitUntil: "domcontentloaded" });
  const cards = page.getByTestId("room-card");
  await expect(cards).toHaveCount(4, { timeout: 30_000 });
  const art = page.getByTestId("room-card-art");
  await expect(art).toHaveCount(2);
  // One ask for the three ids the list gave.
  expect(asked.art).toEqual(["?i=AAAAAAAAAA,BBBBBBBB-_,CCCCCCCCCC"]);
  // A real picture, 32 pixels wide, made here: scaled up smoothly to the card's cover box.
  const shown = await art.evaluateAll((els) =>
    (els as HTMLImageElement[]).map((img) => {
      const c = document.createElement("canvas");
      c.width = 32;
      c.height = 32;
      const g = c.getContext("2d")!;
      g.drawImage(img, 0, 0);
      const px = (x: number, y: number) => Array.from(g.getImageData(x, y, 1, 1).data.slice(0, 3));
      const box = img.getBoundingClientRect();
      return {
        src: img.src.slice(0, 22),
        natural: [img.naturalWidth, img.naturalHeight],
        box: [Math.round(box.width), Math.round(box.height)],
        rendering: getComputedStyle(img).imageRendering,
        topLeft: px(1, 1),
        bottomRight: px(30, 30),
      };
    }),
  );
  for (const s of shown) {
    expect(s.src).toBe("data:image/bmp;base64,");
    expect(s.natural).toEqual([32, 32]);
    // The card's cover box (3.5rem square): larger than the picture, so it is scaled up.
    expect(s.box[0]).toBe(s.box[1]);
    expect(s.box[0]).toBeGreaterThanOrEqual(48);
    expect(s.rendering).toBe("auto");
  }
  // The red to blue cover: red at the top left, blue at the bottom right. The flat one: its colour.
  expect(shown[0].topLeft[0]).toBeGreaterThan(shown[0].topLeft[2] + 60);
  expect(shown[0].bottomRight[2]).toBeGreaterThan(shown[0].bottomRight[0] + 60);
  for (const [i, want] of [200, 30, 40].entries()) expect(Math.abs(shown[1].topLeft[i] - want)).toBeLessThanOrEqual(4);
  // No letter over a cover; the rooms without one keep theirs.
  await expect(cards.nth(0)).not.toContainText(/^G/);
  await expect(cards.nth(2).locator("span.text-lg")).toHaveText("G");
  await expect(cards.nth(3).locator("span.text-lg")).toHaveText("G");
  await expect(cards.nth(0).locator("span.text-lg")).toHaveCount(0);
  expect(await page.content()).not.toContain("onload=alert");

  // A refresh reads the list again and asks for no cover: they are kept on this device.
  const lists = asked.list;
  await page.getByTestId("rooms-refresh").click();
  await expect.poll(() => asked.list).toBeGreaterThan(lists);
  await expect(art).toHaveCount(2);
  expect(asked.art.length).toBe(1);
  // …also after the page is opened again: the two covers are there without asking, and the one
  // ask is for the id that had no usable code.
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("room-card-art")).toHaveCount(2, { timeout: 30_000 });
  await expect.poll(() => asked.art.length).toBe(2);
  expect(asked.art[1]).toBe("?i=CCCCCCCCCC");
  expect(errors).toEqual([]);
});

test("a rooms service without covers leaves the letters, quietly", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  const asked = await serveRoomsWithArt(page, 404);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(`${SITE}/rooms/`, { waitUntil: "domcontentloaded" });
  const cards = page.getByTestId("room-card");
  await expect(cards).toHaveCount(4, { timeout: 30_000 });
  await expect.poll(() => asked.art.length).toBe(1);
  await expect(cards.locator("span.text-lg")).toHaveCount(4);
  await expect(page.getByTestId("room-card-art")).toHaveCount(0);
  await expect(page.getByTestId("rooms-miss")).toHaveCount(0);
  // Not asked again on a refresh.
  const lists = asked.list;
  await page.getByTestId("rooms-refresh").click();
  await expect.poll(() => asked.list).toBeGreaterThan(lists);
  expect(asked.art.length).toBe(1);
  expect(errors).toEqual([]);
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
