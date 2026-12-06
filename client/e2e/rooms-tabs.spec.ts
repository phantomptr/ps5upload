import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";

// The Rooms list in two tabs (13.0.20): Public (the rooms one can ask to join, with every filter
// and sort) and Private (only that people are playing: a count, locked cards, nothing to press).
// The website's committed build (site/rooms/, its languages beside it) at 360 and 420 px in
// English and German, and the app's Rooms tab on a computer and a phone. The hub and the engine
// are answered here. PS5UPLOAD_SHOTS=<dir> also saves a screenshot of each.

const SITE = "https://ps5upload.phantomptr.com";
const HUB = "https://hub.phantomptr.com";
const SHOTS = process.env.PS5UPLOAD_SHOTS;

const ROOM = (i: number, o: Record<string, unknown> = {}) => ({
  room: String.fromCharCode(65 + i).repeat(22),
  name: `Room ${i + 1}`,
  host: `Host ${i + 1}`,
  tag: `t${i}`,
  game: { title: `Game ${i + 1}`, id: null },
  proto: 2,
  ver: "13.0.20",
  slots: [1, 4],
  pw: false,
  lang: "en",
  region: "na-west",
  est_ms: 30,
  age_s: 60,
  caps: ["rooms", "knock"],
  ...o,
});
const LOCKED = [
  { lid: "L".repeat(16), locked: true, game: { title: "Astro Bot", id: "PPSA05678" }, slots: [2, 4], age_s: 3720 },
  { lid: "M".repeat(16), locked: true, slots: [4, 4], age_s: 600 },
  { lid: "N".repeat(16), locked: true, game: { title: "It Takes Two", id: null }, slots: [1, 2], age_s: 60 },
];
const base = { hub: "hub.phantomptr.com", you: { region: "na-west" }, proto: { min: 2, latest: 2 }, next: null };

type Lists = { rooms: unknown[]; locked: unknown[]; count?: { rooms: number; players: number } | null };

/** The hub's answer to a list query: the Private tab's (`only=locked`) or the public one. Every
 *  query seen goes in `asked`. */
function answer(q: URLSearchParams, l: Lists, asked: string[]) {
  asked.push(q.toString());
  if (q.get("only") === "locked") {
    const count = l.count === undefined ? { rooms: l.locked.length, players: 7 } : l.count;
    return { ...base, rooms: l.locked, ...(count ? { private: count } : {}) };
  }
  // The public list never carries a locked row unless asked (`locked=1`).
  const rooms = q.get("near") === "1" ? [] : l.rooms;
  return { ...base, rooms: q.get("locked") === "1" ? [...rooms, ...l.locked] : rooms };
}

const json = (body: unknown) => ({ status: 200, headers: { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "no-store" }, body: JSON.stringify(body) });

/** The website's Rooms page as the site serves it (the page and its lang/ files). */
async function serveSite(page: Page, l: Lists) {
  const html = await readFile(new URL("../../site/rooms/index.html", import.meta.url), "utf8");
  await page.route(`${SITE}/**`, async (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === "/rooms/") return route.fulfill({ contentType: "text/html", body: html });
    const m = /^\/rooms\/lang\/([\w-]+)\.json$/.exec(p);
    if (m) {
      const body = await readFile(new URL(`../../site/rooms/lang/${m[1]}.json`, import.meta.url), "utf8").catch(() => null);
      return body == null ? route.fulfill({ status: 404, body: "" }) : route.fulfill({ contentType: "application/json", body });
    }
    return route.fulfill({ status: 404, body: "" });
  });
  const asked: string[] = [];
  await page.route(`${HUB}/**`, (route) => {
    const u = new URL(route.request().url());
    if (u.pathname !== "/rooms") return route.fulfill(json({}));
    return route.fulfill(json(answer(u.searchParams, l, asked)));
  });
  return asked;
}

async function noSideScroll(page: Page, width: number) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
}

async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
}

const FULL: Lists = { rooms: [ROOM(0), ROOM(1, { pw: true }), ROOM(2, { slots: [3, 4] })], locked: LOCKED };

for (const { locale, width, words } of [
  {
    locale: "en-US",
    width: 420,
    words: { pub: "Public", priv: "Private", summary: "3 private games running now · 7 players", none: "No private games right now.", close: "Close to you (about 70 ms or less)", hint: "Estimated from your region, not measured.", filters: "Filters on (1)", nomatch: "No rooms match your filters." },
  },
  {
    locale: "de-DE",
    width: 360,
    words: { pub: "Öffentlich", priv: "Privat", summary: "3 private Spiele laufen gerade · 7 Spieler", none: "Gerade keine privaten Spiele.", close: "In deiner Nähe (etwa 70 ms oder weniger)", hint: "Geschätzt aus deiner Region, nicht gemessen.", filters: "Filter aktiv (1)", nomatch: "Keine Räume passen zu deinen Filtern." },
  },
]) {
  test.describe(`website Rooms, ${locale} at ${width} px`, () => {
    // A time zone with a region (Close to you needs one).
    test.use({ locale, timezoneId: "America/Los_Angeles", viewport: { width, height: 860 } });

    test("Public and Private tabs, the count, locked cards with nothing to press, the tab kept", async ({ page }) => {
      const asked = await serveSite(page, FULL);
      await page.goto(`${SITE}/rooms/`, { waitUntil: "domcontentloaded" });
      const tabPub = page.getByTestId("rooms-tab-public");
      await expect(tabPub).toHaveText(words.pub, { timeout: 30_000 });
      await expect(tabPub).toHaveAttribute("aria-selected", "true");
      await expect(page.getByTestId("room-card")).toHaveCount(3, { timeout: 30_000 });
      // No locked card on Public, no Show private rooms filter, and never asked for locked rows.
      await expect(page.getByTestId("room-locked")).toHaveCount(0);
      await expect(page.getByTestId("rooms-show-private")).toHaveCount(0);
      expect(asked.every((q) => !q.includes("locked"))).toBe(true);
      await noSideScroll(page, width);
      await shot(page, `site-${locale}-${width}-public`);

      // Close to you: the hint where it is on, Filters on (1), the same near=1 to the hub.
      await page.getByTestId("rooms-close").click();
      await expect(page.getByTestId("rooms-close")).toHaveText(words.close);
      await expect(page.getByTestId("rooms-close-hint")).toHaveText(words.hint);
      await expect(page.getByTestId("rooms-filters-on")).toContainText(words.filters);
      await expect.poll(() => asked.some((q) => new URLSearchParams(q).get("near") === "1")).toBe(true);
      await expect(page.getByTestId("rooms-empty")).toContainText(words.nomatch);
      await noSideScroll(page, width);
      await shot(page, `site-${locale}-${width}-public-filtered-empty`);
      await page.getByTestId("rooms-clear").click();
      await expect(page.getByTestId("room-card")).toHaveCount(3);

      // Private: the count from the hub, the locked cards, the code, nothing to join.
      await page.getByTestId("rooms-tab-private").click();
      await expect(page.getByTestId("rooms-tab-private")).toHaveAttribute("aria-selected", "true");
      await expect(page.getByTestId("rooms-private-summary")).toHaveText(words.summary, { timeout: 30_000 });
      const locked = page.getByTestId("room-locked");
      await expect(locked).toHaveCount(3);
      await expect(locked.first()).toContainText("Astro Bot");
      await expect(locked.locator("button, a")).toHaveCount(0);
      await expect(page.getByTestId("room-card")).toHaveCount(0);
      // The note is there, and the room code box (a code finds the room from anywhere, ROOM_CODES.md).
      await expect(page.getByTestId("rooms-private-note")).toBeVisible();
      await expect(page.getByTestId("rooms-private-code")).toBeVisible();
      // No filters and no sort here.
      await expect(page.getByTestId("rooms-filters")).toHaveCount(0);
      await expect(page.getByTestId("rooms-sort")).toHaveCount(0);
      expect(asked.some((q) => q === "locked=1&only=locked")).toBe(true);
      await noSideScroll(page, width);
      await shot(page, `site-${locale}-${width}-private`);

      // The tab is remembered on this device.
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(page.getByTestId("rooms-private-summary")).toHaveText(words.summary, { timeout: 30_000 });
      await expect(page.getByTestId("rooms-tab-private")).toHaveAttribute("aria-selected", "true");
    });

    test("the Private tab's empty state", async ({ page }) => {
      await serveSite(page, { rooms: [ROOM(0)], locked: [], count: { rooms: 0, players: 0 } });
      await page.goto(`${SITE}/rooms/`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("rooms-tab-private").click();
      await expect(page.getByTestId("rooms-private-empty")).toHaveText(words.none, { timeout: 30_000 });
      await noSideScroll(page, width);
      await shot(page, `site-${locale}-${width}-private-empty`);
    });
  });
}

test("a hub from before the count: the Private tab counts the locked rows it has and drops the public ones", async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 860 });
  const html = await readFile(new URL("../../site/rooms/index.html", import.meta.url), "utf8");
  await page.route(`${SITE}/**`, (route) =>
    new URL(route.request().url()).pathname === "/rooms/" ? route.fulfill({ contentType: "text/html", body: html }) : route.fulfill({ status: 404, body: "" }),
  );
  // An old hub ignores `only`: public rows, then the locked ones (locked=1), and no `private`.
  await page.route(`${HUB}/**`, (route) => route.fulfill(json({ ...base, rooms: [ROOM(0), ...LOCKED] })));
  await page.goto(`${SITE}/rooms/`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("rooms-tab-private").click();
  await expect(page.getByTestId("rooms-private-summary")).toHaveText("3 private games running now · 7 players", { timeout: 30_000 });
  await expect(page.getByTestId("room-locked")).toHaveCount(3);
  await expect(page.getByTestId("room-card")).toHaveCount(0);
});

// The app's Rooms tab (Play › Play Room › Rooms): the same tabs, through the engine's proxy.
for (const vp of [
  { name: "desktop", width: 1280, height: 860 },
  { name: "phone-360", width: 360, height: 800 },
  { name: "phone-420", width: 420, height: 900 },
]) {
  test(`app Rooms tab, ${vp.name}: Public and Private`, async ({ page }) => {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    const asked: string[] = [];
    await page.route(
      (u) => u.pathname.startsWith("/api/"),
      (route) => {
        const u = new URL(route.request().url());
        if (u.pathname === "/api/join/rooms") return route.fulfill(json(answer(u.searchParams, FULL, asked)));
        return route.fulfill(json({}));
      },
    );
    await page.route(`${HUB}/**`, (route) => {
      const u = new URL(route.request().url());
      return route.fulfill(json(u.pathname === "/rooms" ? answer(u.searchParams, FULL, asked) : {}));
    });
    await page.goto("/play", { waitUntil: "domcontentloaded" });
    const skip = page.getByTestId("consoles-add-join-go");
    // A fresh install may open Add a PS5 first: the way past it for someone who only joins.
    if (await skip.isVisible({ timeout: 10_000 }).catch(() => false)) await skip.click();
    await expect(page.getByTestId("rooms-tab")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("room-card")).toHaveCount(3, { timeout: 30_000 });
    await expect(page.getByTestId("room-locked")).toHaveCount(0);
    await noSideScroll(page, vp.width);
    await shot(page, `app-${vp.name}-public`);
    await page.getByTestId("rooms-tab-private").click();
    await expect(page.getByTestId("rooms-private-summary")).toHaveText("3 private games running now · 7 players", { timeout: 30_000 });
    await expect(page.getByTestId("room-locked")).toHaveCount(3);
    await expect(page.getByTestId("room-locked").locator("button, a")).toHaveCount(0);
    // Enter a code, right by the note: the app's code entry.
    await expect(page.getByTestId("rooms-private-code")).toBeVisible();
    await noSideScroll(page, vp.width);
    await shot(page, `app-${vp.name}-private`);
    expect(asked.some((q) => q === "locked=1&only=locked")).toBe(true);
  });
}
