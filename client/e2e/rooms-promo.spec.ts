import { expect, test, type Page } from "@playwright/test";

// "Rooms open now: N public · M private" on Home and Play, a link to the Rooms tab, and Rooms in
// the sidebar: on a computer and a 360 px phone. The engine's rooms proxy is answered here; every
// other engine call fails, as with no PS5 reachable. PS5UPLOAD_SHOTS=<dir> also saves a screenshot.

const SHOTS = process.env.PS5UPLOAD_SHOTS;
const HUB = "https://hub.phantomptr.com";

const ROOM = (i: number) => ({
  room: String.fromCharCode(65 + i).repeat(22),
  name: `Room ${i + 1}`,
  host: `Host ${i + 1}`,
  tag: `t${i}`,
  proto: 2,
  ver: "13.0.20",
  slots: [1, 4],
  caps: ["rooms", "knock"],
  age_s: 60,
});
const base = { hub: "hub.phantomptr.com", proto: { min: 2, latest: 2 }, next: null };
const json = (body: unknown, status = 200) => ({
  status,
  headers: { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "no-store" },
  body: JSON.stringify(body),
});

/** The engine: its rooms proxy answers (`up`) or can't reach the hub; the rest is down. Every
 *  rooms query seen goes in the list returned. */
async function engine(page: Page, up: boolean) {
  const asked: string[] = [];
  await page.addInitScript(() => {
    window.localStorage.setItem("ps5upload.host", "192.0.2.100");
    window.localStorage.setItem("ps5upload.roster.v1", JSON.stringify({ profiles: [{ id: "a", name: "PS5", host: "192.0.2.100" }], active_id: "a" }));
  });
  await page.route(
    (u) => u.pathname.startsWith("/api/"),
    (route) => {
      const u = new URL(route.request().url());
      if (u.pathname !== "/api/join/rooms") return route.fulfill(json({ error: "down" }, 503));
      asked.push(u.searchParams.toString());
      if (!up) return route.fulfill(json({ error: "hub" }, 502));
      if (u.searchParams.get("only") === "locked") return route.fulfill(json({ ...base, rooms: [], private: { rooms: 2, players: 5 } }));
      return route.fulfill(json({ ...base, rooms: [ROOM(0), ROOM(1), ROOM(2)] }));
    },
  );
  await page.route(`${HUB}/**`, (route) => route.fulfill(json({ ...base, rooms: [] })));
  return asked;
}

async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: false });
}

async function noSideScroll(page: Page, width: number) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
}

for (const vp of [
  { name: "desktop", width: 1280, height: 860 },
  { name: "phone-360", width: 360, height: 800 },
]) {
  test(`rooms open now on Home and Play, ${vp.name}`, async ({ page }) => {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    const asked = await engine(page, true);
    await page.goto("/home", { waitUntil: "domcontentloaded" });
    const home = page.getByTestId("home-rooms-open-link");
    await expect(home).toHaveText("Rooms open now: 3 public · 2 private", { timeout: 30_000 });
    await expect(home).toHaveAttribute("href", "/play?mode=rooms");
    await noSideScroll(page, vp.width);
    await home.scrollIntoViewIfNeeded();
    await shot(page, `home-${vp.name}`);
    // The two answers the Rooms list asks for anyway, through the engine: nothing else.
    expect([...asked].sort()).toEqual(["free=1&proto=2", "locked=1&only=locked"]);

    // Play (a PS5 added: Play my PS5): the same line.
    await page.goto("/play", { waitUntil: "domcontentloaded" });
    const play = page.getByTestId("play-rooms-open-link");
    await expect(play).toHaveText("Rooms open now: 3 public · 2 private", { timeout: 30_000 });
    await noSideScroll(page, vp.width);
    await shot(page, `play-${vp.name}`);
    await play.click();
    await expect(page.getByTestId("rooms-tab")).toBeVisible({ timeout: 30_000 });
    // On Rooms itself the line has nothing to add.
    await expect(page.getByTestId("play-rooms-open")).toHaveCount(0);
  });

  test(`no line when the hub can't be reached, ${vp.name}`, async ({ page }) => {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    const asked = await engine(page, false);
    await page.goto("/home", { waitUntil: "domcontentloaded" });
    await expect.poll(() => asked.length, { timeout: 30_000 }).toBeGreaterThanOrEqual(2);
    await expect(page.getByTestId("home-greeting")).toBeVisible();
    await expect(page.getByTestId("home-rooms-open")).toHaveCount(0);
  });
}

test("Rooms in the sidebar opens Play's Rooms tab", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await engine(page, true);
  await page.goto("/home", { waitUntil: "domcontentloaded" });
  const nav = page.getByRole("navigation", { name: "Primary" });
  const rooms = nav.getByRole("link", { name: "Rooms", exact: true });
  await expect(rooms).toBeVisible({ timeout: 30_000 });
  await shot(page, "sidebar-desktop");
  await rooms.click();
  await expect(page).toHaveURL(/\/play$/);
  await expect(page.getByTestId("rooms-tab")).toBeVisible({ timeout: 30_000 });
});
