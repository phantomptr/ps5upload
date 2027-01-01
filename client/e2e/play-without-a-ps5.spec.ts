import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { seedConsole } from "./fixtures/engine";

// Someone with no PS5 of their own joins or watches a friend's Play Room: only hosting needs a PS5.
// Fresh storage (no console saved at all), and then one saved console that does not answer. The
// app starts, nothing makes them add a PS5 first, Play's Rooms list is there, and Ask to join and
// Ask to watch knock on the room through the hub (answered here: "wait", the host is asked). The
// engine is answered here too; nothing is played (no sound).

const ROOM = (i: number, o: Record<string, unknown> = {}) => ({
  room: String.fromCharCode(65 + i).repeat(22),
  name: `Room ${i + 1}`,
  host: `Host ${i + 1}`,
  tag: `t${i}`,
  game: { title: `Game ${i + 1}`, id: null },
  proto: 2,
  ver: "13.0.8",
  slots: [2, 4],
  pw: false,
  lang: "en",
  region: "na-west",
  age_s: 60,
  caps: ["rooms", "knock", "viewers"],
  viewers: [0, 2],
  ...o,
});
const LIST = { hub: "hub.phantomptr.com", you: {}, proto: { min: 2, latest: 2 }, rooms: [ROOM(0), ROOM(1, { slots: [4, 4] })], next: null };

type Knock = { knock?: Record<string, unknown> };

/** The engine (every /api/ call) and the hub: the Rooms list, and a hub socket that answers a knock
 *  with "wait". A saved console's own calls (`/api/ps5/…`) fail as for a PS5 that is off. */
async function fakeEngineAndHub(page: Page, opts: { consoleDown?: boolean } = {}) {
  const knocks: Knock[] = [];
  const consoleCalls: string[] = [];
  await page.route(
    (u) => u.pathname.startsWith("/api/"),
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
      if (path.startsWith("/api/join/rooms")) return json(LIST);
      if (path.startsWith("/api/ps5/")) {
        // The engine's own list of dumps: it asks no PS5 for it.
        if (path !== "/api/ps5/dumps") consoleCalls.push(path);
        if (opts.consoleDown) return json({ error: "the PS5 did not answer", reason: "ps5_unreachable", power: "unreachable" }, 502);
      }
      return json({});
    },
  );
  await page.route("https://hub.phantomptr.com/**", (route) =>
    route.fulfill({ contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(LIST) }),
  );
  await page.routeWebSocket(/hub\.phantomptr\.com\/ws/, (ws) => {
    ws.onMessage((m) => {
      if (typeof m !== "string") return;
      const v = JSON.parse(m) as { t?: string; data?: Knock };
      if (v.t === "join") ws.send(JSON.stringify({ t: "joined", gid: `g${knocks.length + 1}` }));
      if (v.t === "signal" && v.data?.knock) {
        knocks.push(v.data);
        ws.send(JSON.stringify({ t: "signal", from: "host", data: { knock: "wait" } }));
      }
    });
  });
  return { knocks, consoleCalls };
}

const card = (page: Page, i: number) => page.locator(`[data-testid="room-card"][data-room="${String.fromCharCode(65 + i).repeat(22)}"]`);

/** From Play's Rooms list: ask to join Room 1, then (cancelled) ask to watch the full Room 2. */
async function askToJoinThenWatch(page: Page, knocks: Knock[]) {
  await expect(page.getByTestId("rooms-tab")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("room-card")).toHaveCount(2, { timeout: 30_000 });
  // Nothing on the way asks for a PS5.
  await expect(page.getByTestId("play-no-ps5-add").or(page.getByTestId("play-open-setup"))).toHaveCount(0);

  await card(page, 0).getByTestId("room-card-action").click();
  // The rules, once.
  await page.getByTestId("room-notice-accept").click();
  await page.getByTestId("room-knock-name").fill("Sam");
  await page.getByTestId("room-knock-go").click();
  await expect(page.getByText("Waiting for Host 1 to let you in")).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => knocks.length).toBe(1);
  expect(knocks[0].knock).toMatchObject({ name: "Sam", via: "rooms" });
  expect(knocks[0].knock?.role).toBeUndefined();

  // Cancel, back to the list, and watch the room whose seats are all taken.
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByTestId("play-modes").getByRole("radio", { name: "Find a room" }).click();
  await expect(card(page, 1).getByTestId("room-card-full")).toBeVisible({ timeout: 30_000 });
  await card(page, 1).getByTestId("room-card-watch").click();
  await page.getByTestId("room-knock-go").click();
  await expect(page.getByText("You asked to watch. Waiting for Host 2 to let you in")).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => knocks.length).toBe(2);
  expect(knocks[1].knock).toMatchObject({ name: "Sam", role: "viewer" });
}

const VIEWPORTS = [
  { name: "desktop", width: 1280, height: 860 },
  { name: "phone", width: 412, height: 900 },
];

for (const vp of VIEWPORTS) {
  test(`${vp.name}, no PS5 saved: past Add a PS5 to Rooms, ask to join and to watch`, async ({ page }) => {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    const { knocks, consoleCalls } = await fakeEngineAndHub(page);
    await page.goto("/", { waitUntil: "domcontentloaded" });
    // A fresh install opens Add a PS5, with the way past it for someone who only joins friends.
    await expect(page).toHaveURL(/\/connection/, { timeout: 30_000 });
    const skip = page.getByTestId("consoles-add-join-go");
    await expect(skip).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("consoles-add-join")).toContainText("Only the host needs a PS5");
    await skip.click();
    await expect(page).toHaveURL(/\/play/);
    // Play opens on Rooms with no PS5, hosting explained.
    await expect(page.getByTestId("play-modes").getByRole("radio", { name: "Rooms" })).toHaveAttribute("aria-checked", "true");
    await askToJoinThenWatch(page, knocks);
    // Play my PS5 / Your room: what needs a PS5, said calmly, and the ways in that don't.
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("radio", { name: "Your room" }).click();
    await expect(page.getByTestId("play-no-ps5")).toContainText("no PS5 needed");
    await expect(page.getByTestId("play-setup-button")).not.toContainText("·");
    await page.getByTestId("play-no-ps5-code").click();
    await expect(page.getByRole("radio", { name: "Join with a code/link" })).toHaveAttribute("aria-checked", "true");
    expect(consoleCalls).toEqual([]);

    // The next start opens Play again, not Add a PS5.
    await page.waitForTimeout(800); // the last screen is saved after half a second
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await expect(page).toHaveURL(/\/play/, { timeout: 30_000 });
    await expect(page.getByTestId("rooms-tab")).toBeVisible({ timeout: 30_000 });
  });

  test(`${vp.name}, no PS5 saved: Play is in the navigation and the Consoles page offers joining`, async ({ page }) => {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await fakeEngineAndHub(page);
    await page.goto("/connection", { waitUntil: "domcontentloaded" });
    // Add a PS5 closed: the page under it says the same.
    await page.getByRole("dialog").getByRole("button", { name: /close/i }).first().click();
    await expect(page.getByTestId("consoles-empty-join")).toBeVisible({ timeout: 30_000 });
    const nav = vp.name === "phone" ? page.locator("[data-bottom-nav]") : page.getByRole("navigation", { name: "Primary" });
    await nav.getByRole("link", { name: "Play", exact: true }).click();
    await expect(page.getByTestId("rooms-tab")).toBeVisible({ timeout: 30_000 });
  });

  test(`${vp.name}, a saved PS5 that does not answer: Rooms, ask to join and to watch`, async ({ page }) => {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await seedConsole(page);
    const { knocks } = await fakeEngineAndHub(page, { consoleDown: true });
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await expect(page).not.toHaveURL(/\/connection/, { timeout: 30_000 });
    const nav = vp.name === "phone" ? page.locator("[data-bottom-nav]") : page.getByRole("navigation", { name: "Primary" });
    await nav.getByRole("link", { name: "Play", exact: true }).click();
    await expect(page).toHaveURL(/\/play/);
    // Nothing in the way: no dialog over the screen.
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.getByRole("radio", { name: "Rooms" }).click();
    await page.getByTestId("play-modes").getByRole("radio", { name: "Find a room" }).click();
    await askToJoinThenWatch(page, knocks);
  });
}

// The website's join and rooms pages (and the guest page the engine serves) never ask for a PS5.
test("the website's join and rooms pages say nothing about adding a PS5", async () => {
  for (const rel of ["site/join/index.html", "site/rooms/index.html", "engine/crates/ps5upload-engine/src/join_page.html"]) {
    const html = await readFile(new URL(`../../${rel}`, import.meta.url), "utf8");
    for (const words of ["Add a PS5", "No PS5 here yet", "Set up Play for this console first", "Select a console"]) {
      expect(html.includes(words), `${rel}: "${words}"`).toBe(false);
    }
  }
});
