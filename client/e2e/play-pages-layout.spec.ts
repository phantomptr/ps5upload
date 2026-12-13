import type { Server } from "node:http";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { routeEngine, seedConsole } from "./fixtures/engine";
import { serveSite } from "./fixtures/site";

// The website's play pages (/play, /me, /car, /rooms) and the app's Play › Another device, laid out
// on a car's screen, computers, a tablet and a phone, in English, German (long words) and Arabic
// (right to left): nothing wider than the screen, no overlaps, car buttons at least 64 px. The
// engine and the hub are faked here; play-pages-live.spec.ts runs the real ones. With
// PS5UPLOAD_SHOTS=<dir> every state is saved as a PNG there to be looked at.

const SHOTS = process.env.PS5UPLOAD_SHOTS || "";
const TESLA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 Tesla/2026.26";
const LANGS = ["en", "de", "ar"] as const;

let server: Server;
let origin = "";
test.beforeAll(async () => {
  ({ server, origin } = await serveSite(() => "hub.test"));
});
test.afterAll(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
});

async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: false });
}

/** Nothing wider than the screen, and no two of `ids` overlapping. */
async function assertLayout(page: Page, ids: string[] = []) {
  const r = await page.evaluate((ids) => {
    const vw = document.documentElement.clientWidth;
    const wide = [...document.querySelectorAll<HTMLElement>("body *")]
      .filter((el) => {
        const b = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return (
          b.width > 0 &&
          cs.visibility !== "hidden" &&
          cs.position !== "fixed" &&
          (b.right > vw + 1 || b.left < -1)
        );
      })
      .map(
        (el) =>
          `${el.tagName}.${el.getAttribute("data-testid") ?? el.className.toString().slice(0, 40)}`,
      )
      .slice(0, 5);
    const boxes = ids.map(
      (id) =>
        document
          .querySelector(`[data-testid="${id}"]`)
          ?.getBoundingClientRect() ?? null,
    );
    const overlaps: string[] = [];
    boxes.forEach((a, i) =>
      boxes.forEach((b, j) => {
        if (!a || !b || j <= i) return;
        if (
          a.left < b.right - 1 &&
          b.left < a.right - 1 &&
          a.top < b.bottom - 1 &&
          b.top < a.bottom - 1
        )
          overlaps.push(`${ids[i]}×${ids[j]}`);
      }),
    );
    return {
      scroll: document.documentElement.scrollWidth - vw,
      wide,
      overlaps,
    };
  }, ids);
  expect(
    r.scroll,
    `page wider than the screen: ${r.wide.join(", ")}`,
  ).toBeLessThanOrEqual(1);
  expect(r.wide).toEqual([]);
  expect(r.overlaps).toEqual([]);
}

/** Every button on a car screen is at least 64 px tall. */
async function assertBigButtons(page: Page) {
  const small = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("button, select, input")]
      .filter(
        (el) =>
          el.offsetParent !== null &&
          el.getBoundingClientRect().height < 63.5 &&
          !el.closest("[data-join-game]"),
      )
      .map(
        (el) =>
          `${el.getAttribute("data-testid") ?? el.tagName}:${Math.round(el.getBoundingClientRect().height)}`,
      ),
  );
  expect(small).toEqual([]);
}


interface Hub {
  find: { status: number; body: unknown; delayMs?: number };
  rooms: unknown[] | "offline";
  roomsDelayMs: number;
}

/** A room as the hub's list has it. */
function room(i: number, name: string, game: string | null, inRoom: number) {
  return {
    room: `Room${i}aaaaaaaaaaaaaaaaa`.slice(0, 22),
    name,
    host: ["Alex", "Mia", "Jonas"][i % 3],
    tag: "a1b2",
    game: game ? { title: game } : null,
    proto: 2,
    ver: "13.1.36",
    caps: [],
    slots: [inRoom, 4],
    pw: false,
    lang: "en",
    age_s: 600,
  };
}
const THREE = [
  room(0, "Friday night co-op with the whole family", "It Takes Two", 1),
  room(1, "Racing, all welcome", "Gran Turismo 7", 3),
  room(2, "Chill", null, 2),
];

/** The hub as the pages ask it. */
async function fakeHub(page: Page, h: Partial<Hub> = {}): Promise<Hub> {
  const hub: Hub = { find: { status: 404, body: { why: "no_code", tries_left: 4 } }, rooms: [], roomsDelayMs: 0, ...h };
  await page.route("https://hub.test/**", async (route) => {
    const u = new URL(route.request().url());
    const json = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body), headers: { "access-control-allow-origin": "*" } });
    if (u.pathname === "/self/find") {
      if (hub.find.delayMs) await new Promise((r) => setTimeout(r, hub.find.delayMs));
      return json(hub.find.status, hub.find.body);
    }
    if (u.pathname === "/rooms/find") return json(404, { why: "no_room" });
    if (u.pathname === "/rooms") {
      if (hub.roomsDelayMs) await new Promise((r) => setTimeout(r, hub.roomsDelayMs));
      return hub.rooms === "offline" ? route.abort() : json(200, { v: 1, rooms: hub.rooms, next: null });
    }
    return json(404, {});
  });
  // A hub socket that takes the join and never answers the offer: "Connecting…" stays.
  await page.routeWebSocket(/hub\.test\/ws/, (ws) => {
    ws.onMessage((m) => {
      const v = JSON.parse(String(m)) as { t?: string };
      if (v.t === "join") ws.send(JSON.stringify({ t: "joined", gid: "g1" }));
    });
  });
  return hub;
}

/** A device remembered by 13.1.35 (no PS5s named), and by this one with one or two. */
const OLD_DEVICE = {
  v: 1,
  room: "AbCdEfGhIjKlMnOpQrStUh",
  hub: "hub.test",
  device: "dev_0123456789",
  secret: "c2VjcmV0LXNlY3JldC1zZWNyZXQtc2VjcmV0LXNlY3I",
  host: "Desk at home",
  saved: 1,
};
const ONE = { ...OLD_DEVICE, consoles: [{ id: "consoleAAAAAAAA1", name: "Living room PS5", now: true }] };
const TWO = { ...ONE, consoles: [...ONE.consoles, { id: "consoleBBBBBBBB2", name: "Bedroom PS5 with a long name", now: false }] };

async function open(browser: Browser, size: { width: number; height: number }, o: { ua?: string; touch?: boolean; device?: unknown; screen?: { width: number; height: number } } = {}) {
  const ctx = await browser.newContext({ viewport: size, ...(o.screen ? { screen: o.screen } : {}), userAgent: o.ua, hasTouch: !!o.touch });
  if (o.device) await ctx.addInitScript((d) => localStorage.setItem("ps5upload.self.v1", JSON.stringify(d)), o.device);
  return { ctx, page: await ctx.newPage() };
}

const PAGE_SIZES = [
  { name: "car", width: 1920, height: 1200 },
  { name: "desktop", width: 1440, height: 900 },
  { name: "tablet", width: 1024, height: 768 },
  { name: "phone", width: 390, height: 844 },
] as const;

for (const size of PAGE_SIZES)
  for (const lang of LANGS)
    test(`/play and /me at ${size.name} ${size.width}x${size.height}, ${lang}`, async ({ browser }) => {
      test.setTimeout(120_000);
      const tag = `${size.name}-${lang}`;
      const touch = size.name === "phone" || size.name === "tablet";
      for (const [state, device, rooms] of [
        ["new", null, THREE],
        ["remembered", ONE, []],
        ["two", TWO, "offline"],
      ] as const) {
        const { ctx, page } = await open(browser, size, { device, touch });
        await fakeHub(page, { rooms: rooms as Hub["rooms"], roomsDelayMs: state === "new" ? 500 : 0 });
        await page.goto(`${origin}/play/?lang=${lang}`);
        const find = page.getByTestId("play-find");
        await expect(find).toBeVisible({ timeout: 20_000 });
        // The list comes in without moving what is already there.
        const before = await page.getByTestId("play-car").boundingBox();
        await expect(find).toHaveAttribute("data-state", state === "new" ? "3" : state === "two" ? "off" : "0", { timeout: 30_000 });
        const after = await page.getByTestId("play-car").boundingBox();
        if (state === "new" || size.width >= 1024) expect(Math.abs(before!.y - after!.y)).toBeLessThan(0.5);
        await assertLayout(page, ["play-mine", "play-join", "play-find", "play-car", "play-get"]);
        await shot(page, `play-${state}-${tag}`);
        const [mine, join] = [(await page.getByTestId("play-mine").boundingBox())!, (await page.getByTestId("play-join").boundingBox())!];
        if (size.width >= 1024) expect(Math.abs(mine.y - join.y)).toBeLessThan(2);
        else expect(join.y).toBeGreaterThan(mine.y + mine.height);
        if (state === "new") {
          await page.goto(`${origin}/me?lang=${lang}`);
          await expect(page.getByTestId("me-code-input")).toBeFocused({ timeout: 20_000 });
          await assertLayout(page, ["me-code", "me-where", "me-device"]);
          await shot(page, `me-code-${tag}`);
          await page.getByTestId("me-code-input").fill("k7qxm 2pa9f");
          await expect(page.getByTestId("me-code-input")).toHaveValue("K7QXM-2PA9F");
          const over = await page.getByTestId("me-code-input").evaluate((el: HTMLInputElement) => el.scrollWidth - el.clientWidth);
          expect(over).toBeLessThanOrEqual(0);
          await page.getByTestId("me-code-go").click();
          await expect(page.getByTestId("me-code-error")).toBeVisible({ timeout: 15_000 });
          await assertLayout(page);
          await shot(page, `me-code-error-${tag}`);
        } else {
          await page.goto(`${origin}/me?lang=${lang}`);
          const play = page.getByTestId("me-play").first();
          if (touch) await expect(play).toBeVisible({ timeout: 20_000 });
          else await expect(play).toBeFocused({ timeout: 20_000 });
          await expect(page.getByTestId("me-ps5")).toHaveCount(state === "two" ? 2 : 1);
          await assertLayout(page, ["me-mine", "me-device"]);
          await shot(page, `me-${state}-${tag}`);
        }
        await ctx.close();
      }
    });

for (const lang of LANGS)
  test(`the car view with the address bar there, and back in full screen with nothing kept, ${lang}`, async ({ browser }) => {
    test.setTimeout(90_000);
    // The bar takes 80 px of the car's screen.
    const { ctx, page } = await open(browser, { width: 1920, height: 1120 }, { ua: TESLA, touch: true, screen: { width: 1920, height: 1200 } });
    await fakeHub(page);
    const trips: string[] = [];
    await ctx.route("https://www.youtube.com/redirect**", async (route) => {
      trips.push(route.request().url());
      await route.fulfill({ status: 200, contentType: "text/html", body: "<a id=go href='#'>Go to site</a>" });
    });
    await page.goto(`${origin}/car/?lang=${lang}`);
    await expect(page.getByTestId("car-bar")).toBeVisible({ timeout: 20_000 });
    await assertLayout(page, ["car-bar", "car-mine", "car-room", "car-full", "car-pad", "car-lang"].slice(0, 3));
    await assertBigButtons(page);
    await shot(page, `car-first-${lang}`);
    await page.getByTestId("car-bar").getByTestId("car-full").click();
    await expect.poll(() => trips.length).toBe(1);
    // The address as it is: nothing to encode, nothing of this page in it.
    expect(trips[0]).toBe(`https://www.youtube.com/redirect?q=${origin}/car/full/`);
    // Back in a view of the car's own, as tall as its screen, that remembers nothing.
    const view = await open(browser, { width: 1920, height: 1200 }, { ua: TESLA, touch: true });
    await fakeHub(view.page);
    await view.page.goto(`${origin}/car/full/?lang=${lang}`);
    await expect(view.page.getByTestId("car-home")).toBeVisible({ timeout: 20_000 });
    await expect(view.page.getByTestId("car-lost")).toBeVisible();
    await expect(view.page.getByTestId("car-bar")).toHaveCount(0);
    expect(view.page.url()).not.toContain("resume");
    await expect(view.page.getByTestId("car-trouble-line")).toContainText("kept:no");
    await assertLayout(view.page, ["car-mine", "car-room"]);
    await assertBigButtons(view.page);
    await shot(view.page, `car-back-lost-${lang}`);
    await view.page.getByTestId("car-mine").click();
    await expect(view.page.getByTestId("me-code-input")).toBeFocused();
    const box = (await view.page.getByTestId("me-code-input").boundingBox())!;
    expect(box.y + box.height).toBeLessThan(640);
    await shot(view.page, `car-code-${lang}`);
    await view.page.getByTestId("me-code-back").click();
    await view.page.getByTestId("car-room").click();
    await view.page.getByTestId("car-room-code-input").fill("k7p2q9");
    await expect(view.page.getByTestId("car-room-code-input")).toHaveValue("K7P-2Q9");
    await view.page.getByTestId("car-room-code-go").click();
    await expect(view.page.getByTestId("car-room-code-error")).toBeVisible({ timeout: 15_000 });
    await assertBigButtons(view.page);
    await shot(view.page, `car-room-${lang}`);
    // A code from home typed here goes where it belongs.
    await view.page.getByTestId("car-room-code-input").fill("k7qxm2pa9f");
    await view.page.getByTestId("car-room-code-go").click();
    await expect(view.page.getByTestId("me-code-error")).toBeVisible({ timeout: 15_000 });
    await view.ctx.close();
    await ctx.close();
  });

test("a smaller car screen with the address bar: the first step and both choices show at once", async ({ browser }) => {
  const { ctx, page } = await open(browser, { width: 1200, height: 720 }, { ua: TESLA, touch: true, screen: { width: 1200, height: 800 } });
  await fakeHub(page);
  for (const lang of LANGS) {
    await page.goto(`${origin}/car/?lang=${lang}`);
    await expect(page.getByTestId("car-bar")).toBeVisible({ timeout: 20_000 });
    for (const id of ["car-bar", "car-mine", "car-room"]) {
      const b = (await page.getByTestId(id).boundingBox())!;
      expect(b.y + b.height, `${id}, ${lang}`).toBeLessThanOrEqual(720);
    }
    await expect(page.getByTestId("car-full")).toHaveCount(1);
    await assertLayout(page, ["car-bar", "car-mine", "car-room"]);
    await shot(page, `car-small-${lang}`);
  }
  await page.getByTestId("car-bar-no").click();
  await expect(page.getByTestId("car-full")).toHaveCount(1);
  await ctx.close();
});

test("back from YouTube with the bar still there: said, and offered again", async ({ browser }) => {
  const { ctx, page } = await open(browser, { width: 1920, height: 1120 }, { ua: TESLA, touch: true, screen: { width: 1920, height: 1200 }, device: TWO });
  await fakeHub(page);
  await page.goto(`${origin}/car/full/`);
  await expect(page.getByTestId("car-bar")).toContainText("The address bar is still there", { timeout: 20_000 });
  await shot(page, "car-back-still-en");
  await page.getByTestId("car-bar-no").click();
  await expect(page.getByTestId("car-bar")).toHaveCount(0);
  await ctx.close();
});

test("the four pages lead to each other, Back works, and no address holds a code", async ({ page }) => {
  await fakeHub(page, { rooms: THREE });
  await page.goto(`${origin}/play`);
  await expect(page.getByTestId("site-nav-play")).toHaveAttribute("aria-current", "page", { timeout: 20_000 });
  await page.getByTestId("site-nav-me").click();
  await expect(page.getByTestId("me-home")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("site-nav-me")).toHaveAttribute("aria-current", "page");
  await page.getByTestId("site-nav-rooms").click();
  await expect(page.getByTestId("site-nav-rooms")).toHaveAttribute("aria-current", "page", { timeout: 20_000 });
  await page.goBack();
  await expect(page.getByTestId("me-home")).toBeVisible({ timeout: 20_000 });
  await page.goBack();
  await expect(page.getByTestId("play-home")).toBeVisible({ timeout: 20_000 });
  // A code from home typed where a room code goes opens My PS5 with it.
  await page.getByTestId("play-join-code").fill("k7qxm2pa9f");
  await page.getByTestId("play-join-go").click();
  await expect(page.getByTestId("me-code-input")).toHaveValue("K7QXM-2PA9F", { timeout: 20_000 });
  expect(page.url().toUpperCase()).not.toContain("K7QXM");
  await page.goBack();
  await page.getByTestId("play-car").click();
  await expect(page.getByTestId("car-home")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("site-header")).toHaveCount(0);
  // A room opens with its details in the fragment only.
  await page.goto(`${origin}/play`);
  await page.getByTestId("play-room").first().click();
  await expect(page).toHaveURL(/\/join\/#/);
});

test("a device remembered by 13.1.35 plays with no new code, from /play, /me and /car", async ({ browser }) => {
  test.setTimeout(90_000);
  const { ctx, page } = await open(browser, { width: 1440, height: 900 }, { device: OLD_DEVICE });
  await fakeHub(page);
  await page.goto(`${origin}/play`);
  await expect(page.getByTestId("play-mine")).toContainText("Desk at home", { timeout: 20_000 });
  await page.getByTestId("me-play").click();
  await expect(page.getByTestId("me-step-line")).toContainText("Connecting to", { timeout: 20_000 });
  await shot(page, "me-connecting-desktop-en");
  // Cancel: My PS5, not a blank page; a reload stays there.
  await page.getByTestId("me-step-cancel").click();
  await expect(page.getByTestId("me-play")).toBeVisible();
  expect(new URL(page.url()).hash).toBe("");
  for (const old of ["/me", "/join/?go=me"]) {
    await page.goto(`${origin}${old}`);
    await page.getByTestId("me-play").click({ timeout: 20_000 });
    await expect(page.getByTestId("me-step-line")).toBeVisible();
  }
  for (const old of ["/car", "/join/?go=car"]) {
    await page.goto(`${origin}${old}`);
    await expect(page.getByTestId("car-mine-sub")).toContainText("Desk at home", { timeout: 20_000 });
    await page.getByTestId("car-mine").click();
    await expect(page.getByTestId("me-step-line")).toBeVisible();
  }
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("ps5upload.self.v1")!).device)).toBe("dev_0123456789");
  await ctx.close();
});

test("keyboard and a TV remote move through /play and the car view", async ({ page }) => {
  await fakeHub(page);
  await page.goto(`${origin}/car/`);
  await expect(page.getByTestId("car-mine")).toBeFocused({ timeout: 20_000 });
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("car-room")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("car-room-code-input")).toBeFocused();
  await page.goto(`${origin}/play/`);
  await page.getByTestId("play-mine-code").focus();
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("play-join-code")).toBeFocused();
  await page.keyboard.type("k7p2q9");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("play-join-hint")).toContainText("No open room has that room code", { timeout: 15_000 });
});

test("the code fields don't look like a sign-in", async ({ page }) => {
  await fakeHub(page);
  for (const [path, field] of [
    ["/me", "me-code-input"],
    ["/play", "play-join-code"],
  ]) {
    await page.goto(`${origin}${path}`);
    const f = page.getByTestId(field);
    await expect(f).toHaveAttribute("type", "text", { timeout: 20_000 });
    expect(await f.getAttribute("autocomplete")).toMatch(/^(off|one-time-code)$/);
    expect(await f.getAttribute("name")).not.toMatch(/pass|pw|user|login|secret/i);
    await expect(page.locator('input[type="password"]')).toHaveCount(0);
  }
});

test("a picture drawn on a canvas goes full screen as a video, and is put back as it was", async ({ page }) => {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.evaluate(async () => {
    const { enterVideoFull } = (await import(/* @vite-ignore */ "/src/join/videoFull.ts" as string)) as typeof import("../src/join/videoFull");
    document.body.innerHTML = '<div id="box" style="position:fixed;inset:0"><canvas width="640" height="360"></canvas></div><button id="go" style="position:fixed;z-index:9;left:0;top:0">go</button>';
    const g = document.querySelector("canvas")!.getContext("2d")!;
    let n = 0;
    setInterval(() => {
      g.fillStyle = n++ % 2 ? "#0a0" : "#00a";
      g.fillRect(0, 0, 640, 360);
    }, 30);
    const w = window as unknown as { exits: number; full?: { exit: () => Promise<void> } };
    w.exits = 0;
    document.querySelector("#go")!.addEventListener("click", () => {
      void enterVideoFull(document.querySelector<HTMLElement>("#box")!, () => w.exits++).then((f) => (w.full = f));
    });
  });
  await page.locator("#go").click();
  const state = () =>
    page.evaluate(() => {
      const v = document.fullscreenElement as HTMLVideoElement | null;
      return { tag: v?.tagName ?? null, w: v?.videoWidth ?? 0, paused: v?.paused ?? null };
    });
  await expect.poll(state).toEqual({ tag: "VIDEO", w: 640, paused: false });
  // A live picture is never left paused.
  await page.evaluate(() => (document.fullscreenElement as HTMLVideoElement).pause());
  await expect.poll(async () => (await state()).paused).toBe(false);
  await page.evaluate(() => (window as unknown as { full: { exit: () => Promise<void> } }).full.exit());
  await expect.poll(() => page.evaluate(() => [document.fullscreenElement, document.querySelectorAll("video").length, (window as unknown as { exits: number }).exits])).toEqual([null, 0, 1]);
});

// ── The app: Play › Another device ────────────────────────────────────────────────────────────

const PS5 = "192.168.1.100";
interface Home {
  code: boolean;
  active: boolean;
  ending: boolean;
  devices: number;
  canStart: boolean;
}

function homeView(h: Home) {
  const now = Math.floor(Date.now() / 1000);
  const names = ["Tesla", "Windows PC with a much longer name than usual", "iPhone", "Mac"];
  return {
    page: "ps5upload.phantomptr.com/me",
    page_url: "https://ps5upload.phantomptr.com/me/",
    car_page: "ps5upload.phantomptr.com/car",
    ready: true,
    why: null,
    start: true,
    can_start: h.canStart,
    picture: { height: 1080, fps: 60, own: false },
    code: h.code ? { code: "K7QXM2PA9F", display: "K7QXM-2PA9F", expires_in_s: 581, console: PS5, console_name: "Living room PS5" } : null,
    active: h.active ? { name: "Tesla", device: "d0", since_s: 740, connected: true, console: PS5 } : null,
    starting: null,
    started: null,
    ending: h.ending ? { device: "Tesla", console: PS5, console_name: "Living room PS5", at_unix: now - 900, in_s: 45 } : null,
    devices: names.slice(0, h.devices).map((name, i) => ({ id: `d${i}`, name, added_unix: now - 86400, last_used_unix: i === 3 ? null : now - 120 * (i + 1) * 30, console: PS5 })),
    host: "Ann",
  };
}

async function fakeHome(page: Page, h: Home): Promise<string[]> {
  const asked: string[] = [];
  await routeEngine(page, (path) => {
    asked.push(path);
    if (path === "/api/version") return { version: "13.1.36", caps: {} };
    if (path === "/api/ps5/rp/session") return { host: null };
    if (path === "/api/join/self/code") h.code = true;
    if (path.startsWith("/api/join/self")) return homeView(h);
    return {};
  });
  return asked;
}

const APP_SIZES = [
  { name: "wide", width: 2560, height: 1300 },
  { name: "desktop", width: 1440, height: 900 },
  { name: "tablet", width: 1024, height: 768 },
  { name: "phone", width: 390, height: 844 },
  { name: "narrow", width: 360, height: 760 },
] as const;

for (const size of APP_SIZES)
  for (const lang of LANGS)
    test(`Another device in the app at ${size.name} ${size.width}x${size.height}, ${lang}`, async ({ page }) => {
      await page.setViewportSize(size);
      await page.addInitScript((l) => window.localStorage.setItem("ps5upload.lang", l), lang);
      await seedConsole(page);
      const h: Home = { code: false, active: false, ending: false, devices: 0, canStart: true };
      const asked = await fakeHome(page, h);
      await page.goto("/play?mode=device", { waitUntil: "domcontentloaded" });
      const tab = page.getByTestId("another-device");
      await expect(page.getByTestId("pfd-none")).toBeVisible({ timeout: 30_000 });
      const tag = `${size.name}-${lang}`;
      await assertLayout(page, ["pfd", "here", "pfd-more"]);
      // No Start and no picture on this tab, and the tabs read whole.
      await expect(page.getByTestId("rp-start")).toHaveCount(0);
      await expect(page.locator("video, canvas")).toHaveCount(0);
      const tops = await page.getByTestId("play-modes").getByRole("radiogroup").first().getByRole("radio").evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));
      expect(new Set(tops).size, "one row of tabs").toBe(1);
      const cut = await page.getByTestId("play-modes").getByRole("radio").evaluateAll((els) => els.filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent));
      expect(cut).toEqual([]);
      await shot(page, `app-device-empty-${tag}`);
      // One left and one right edge for everything on the tab.
      const edges = async () => {
        const [t, a, b, m] = await Promise.all([tab, page.getByTestId("pfd"), page.getByTestId("here"), page.getByTestId("pfd-more")].map((l) => l.boundingBox()));
        expect(Math.abs(m!.x - t!.x)).toBeLessThanOrEqual(1);
        expect(Math.abs(m!.width - t!.width)).toBeLessThanOrEqual(1);
        const left = Math.min(a!.x, b!.x);
        const right = Math.max(a!.x + a!.width, b!.x + b!.width);
        expect(Math.abs(left - t!.x)).toBeLessThanOrEqual(1);
        expect(Math.abs(right - (t!.x + t!.width))).toBeLessThanOrEqual(1);
      };
      await edges();
      await page.getByTestId("pfd-start").click();
      await expect(page.getByTestId("pfd-warning")).toBeVisible();
      await assertLayout(page);
      await shot(page, `app-device-warning-${tag}`);
      h.devices = 1;
      await page.getByTestId("pfd-make").click();
      await expect(page.getByTestId("pfd-code")).toHaveText("K7QXM-2PA9F");
      await expect(page.getByTestId("pfd-device")).toHaveCount(1);
      await assertLayout(page, ["pfd-code", "pfd-left", "pfd-copy", "pfd-new", "pfd-end"]);
      await edges();
      const [card, code] = [(await page.getByTestId("pfd").boundingBox())!, (await page.getByTestId("pfd-code").boundingBox())!];
      expect(code.x).toBeGreaterThanOrEqual(card.x);
      expect(code.x + code.width).toBeLessThanOrEqual(card.x + card.width);
      await shot(page, `app-device-code-${tag}`);
      // It plays from there: one line, End and Watch here.
      h.code = false;
      h.active = true;
      h.devices = 4;
      await expect(page.getByTestId("self-line")).toHaveAttribute("data-kind", "playing", { timeout: 5000 });
      await expect(page.getByTestId("pfd-device")).toHaveCount(4);
      await assertLayout(page, ["self-line", "pfd", "here", "pfd-more"]);
      await shot(page, `app-device-playing-${tag}`);
      if (lang === "en") await expect(page.getByTestId("self-line")).toContainText("Tesla is playing Living room · 12 min");
      h.active = false;
      h.ending = true;
      await expect(page.getByTestId("self-line")).toHaveAttribute("data-kind", "ending", { timeout: 5000 });
      h.ending = false;
      await expect(page.getByTestId("self-line")).toHaveCount(0, { timeout: 5000 });
      // Not paired: no code can be made, the way to set it up is.
      h.canStart = false;
      await expect(page.getByTestId("pfd-unpaired")).toBeVisible({ timeout: 5000 });
      await expect(page.getByTestId("pfd-start")).toHaveCount(0);
      await assertLayout(page);
      await shot(page, `app-device-unpaired-${tag}`);
      // Nothing here ever touched this computer's own stream.
      expect(asked.filter((p) => /\/rp\/(start|ws)/.test(p))).toEqual([]);
      // Play here: as before, one press from the tabs, and remembered.
      h.canStart = true;
      h.active = true;
      await page.getByTestId("play-modes").getByRole("radio").first().click();
      await expect(page.getByTestId("rp-start")).toBeVisible();
      await expect(page.getByTestId("self-line")).toBeVisible({ timeout: 8000 });
      await assertLayout(page);
      await shot(page, `app-here-while-playing-${tag}`);
      h.active = false;
      await expect(page.getByTestId("self-line")).toHaveCount(0, { timeout: 8000 });
      await shot(page, `app-here-${tag}`);
      await page.goto("/play", { waitUntil: "domcontentloaded" });
      await expect(page.getByTestId("rp-start")).toBeVisible({ timeout: 20_000 });
    });

// ── The Play Room panel: as in 13.1.33 (its steps side by side on a computer) ────────────────────

const KEY = "00112233445566778899aabbccddeeff";
const ROOM_LINK = `http://192.168.1.9:19113/join#i=${KEY}&n=Ann`;

async function fakeRoomEngine(page: Page) {
  await routeEngine(page, (path) => {
    if (path === "/api/version") return { version: "13.1.35", caps: {} };
    if (path === "/api/ps5/rp/session") return { host: null };
    if (path.startsWith("/api/join/self")) return homeView({ code: false, active: false, ending: false, devices: 0, canStart: true });
    if (!path.startsWith("/api/join")) return {};
    const invite = {
      key: KEY,
      code: "K7M2QX",
      code_display: "K7M-2QX",
      url: ROOM_LINK,
      urls: [ROOM_LINK],
      expires_in_s: 1800,
      share: { url: ROOM_LINK, works: "wifi", why: "setting" },
      internet: null,
    };
    const whole = {
      open: true,
      console: "192.168.1.100",
      playing: true,
      host_away_s: null,
      invite,
      owner_link: null,
      players_in: 0,
      guests: [],
      pending: [],
      settings: {
        block_system_buttons: true,
        max_players: 3,
        stream_seat: false,
        internet_invites: false,
        invites: "wifi",
        hub_url: "wss://hub.phantomptr.com/ws",
        stun: [],
        upnp: true,
      },
      max_guests: 3,
      internet: null,
      ws: "ws://192.168.1.50:19113/api/join/ws",
    };
    if (path === "/api/join/invite") return invite;
    if (path === "/api/join/settings") return { settings: whole.settings };
    return whole;
  });
  await page.routeWebSocket(/\/api\/ps5\/rp\/ws/, (ws) => {
    ws.onMessage((m) => {
      if ((JSON.parse(String(m)) as { host?: string }).host)
        ws.send(JSON.stringify({ stage: "first_frame" }));
    });
  });
}

for (const size of [
  { name: "desktop", width: 1440, height: 900 },
  { name: "wide", width: 2560, height: 1300 },
  { name: "phone", width: 390, height: 844 },
] as const) {
  for (const lang of ["en", "de"] as const) {
    test(`the Play Room panel at ${size.name} ${size.width}x${size.height}, ${lang}`, async ({
      page,
    }) => {
      // Opened on a computer's window (the stream bar's button), then the window as asked.
      await page.setViewportSize({
        width: size.name === "wide" ? size.width : 1440,
        height: 900,
      });
      await page.addInitScript(
        (l) => window.localStorage.setItem("ps5upload.lang", l),
        lang,
      );
      await seedConsole(page);
      await fakeRoomEngine(page);
      await page.goto("/play", { waitUntil: "domcontentloaded" });
      await page.getByTestId("rp-start").click({ timeout: 30_000 });
      await page.getByTestId("rp-toolbar").hover();
      await page.getByTestId("rp-together").click();
      await page.setViewportSize({ width: size.width, height: size.height });
      const panel = page.getByTestId("pt-panel");
      await expect(panel).toBeVisible({ timeout: 15_000 });
      await expect(panel.getByTestId("pt-step-1")).toBeVisible();
      // No "Play as me" in the room's steps any more (13.1.34's box broke this grid).
      await expect(panel.getByTestId("pt-owner")).toHaveCount(0);
      const steps = await panel
        .locator('[data-testid^="pt-step-"]')
        .evaluateAll((els) =>
          els
            .map((e) => e.getBoundingClientRect())
            .map((b) => ({ x: b.x, y: b.y, w: b.width, h: b.height })),
        );
      expect(steps.length).toBeGreaterThanOrEqual(3);
      if (size.name !== "phone") {
        // Side by side, each wide enough to read.
        for (const s of steps.slice(0, 3))
          expect(s.w).toBeGreaterThanOrEqual(200);
        expect(Math.abs(steps[0].y - steps[1].y)).toBeLessThan(2);
      }
      // Headings never on top of each other.
      const heads = await panel
        .locator('[data-testid^="pt-step-"] h4')
        .evaluateAll((els) =>
          els
            .map((e) => e.getBoundingClientRect())
            .map((b) => [b.left, b.top, b.right, b.bottom]),
        );
      for (let i = 0; i < heads.length; i++)
        for (let j = i + 1; j < heads.length; j++) {
          const [a, b] = [heads[i], heads[j]];
          expect(
            a[0] < b[2] - 1 &&
              b[0] < a[2] - 1 &&
              a[1] < b[3] - 1 &&
              b[1] < a[3] - 1,
            `step headings ${i} and ${j} overlap`,
          ).toBe(false);
        }
      await assertLayout(page);
      if (SHOTS)
        await page.screenshot({
          path: `${SHOTS}/room-panel-${size.name}-${lang}.png`,
        });
    });
  }
}
