import { readFile } from "node:fs/promises";
import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

// Viewers in Play Rooms (13.0.8), the guest's side: the website's Rooms list (both counts, "Ask
// to watch", the "Can watch" chip) and a friend's browser that watches through the guest page
// (the committed builds: site/rooms/index.html, the engine's join_page.html), the hub and the
// engine answered here. A viewer's page sends no controller frame, keyframe ask or ready answer;
// the host pauses and resumes them, and moves them to a seat. Everything muted
// (playwright.config.ts --mute-audio).

const SITE = "https://ps5upload.phantomptr.com";
const HUB = "https://hub.phantomptr.com";
const INVITE = "00112233445566778899aabbccddeeff";

const built = (rel: string) => readFile(new URL(`../../${rel}`, import.meta.url), "utf8");

const room = (i: number, o: Record<string, unknown>) => ({
  room: `${String.fromCharCode(65 + i)}`.repeat(22),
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
  ...o,
});

test("the Rooms list: both counts, Ask to watch, a full room still watchable, and the Can watch chip", async ({ page }) => {
  const html = await built("site/rooms/index.html");
  await page.route(`${SITE}/**`, (route) =>
    new URL(route.request().url()).pathname === "/rooms/" ? route.fulfill({ contentType: "text/html", body: html }) : route.fulfill({ status: 404, body: "" }),
  );
  const rooms = [
    // Seats free, a viewer's place free.
    room(0, { viewers: [1, 2] }),
    // Every seat taken, a viewer's place free: watching is what it offers.
    room(1, { slots: [4, 4], viewers: [0, 2] }),
    // A 13.0 host: lists "watch" (admits nobody), so nothing about viewers shows.
    room(2, { caps: ["rooms", "knock", "watch"], viewers: [0, 2] }),
    // Viewers' places all taken.
    room(3, { viewers: [2, 2] }),
  ];
  await page.route(`${HUB}/**`, (route) =>
    route.fulfill({
      headers: { "content-type": "application/json", "access-control-allow-origin": SITE, "cache-control": "no-store" },
      body: JSON.stringify({ you: {}, proto: { min: 2, latest: 2 }, rooms, next: null }),
    }),
  );
  await page.goto(`${SITE}/rooms/`, { waitUntil: "domcontentloaded" });
  const cards = page.getByTestId("room-card");
  await expect(cards).toHaveCount(4, { timeout: 30_000 });
  // (The list's own order puts a full room last: each card by its room.)
  const byRoom = (i: number) => page.locator(`[data-testid="room-card"][data-room="${String.fromCharCode(65 + i).repeat(22)}"]`);
  const [a, b, c, d] = [0, 1, 2, 3].map(byRoom);

  await expect(a.getByTestId("room-card-facts")).toContainText("2/4 players · 1/2 viewers");
  await expect(a.getByTestId("room-card-watch")).toHaveText("Ask to watch");
  await expect(a.getByTestId("room-card-action")).toHaveText("Ask to join");

  await expect(b.getByTestId("room-card-facts")).toContainText("4/4 players · 0/2 viewers");
  await expect(b.getByTestId("room-card-full")).toHaveText("Full. You can still watch.");
  await expect(b.getByTestId("room-card-watch")).toBeEnabled();
  await expect(b.getByTestId("room-card-action")).toHaveCount(0);

  await expect(c.getByTestId("room-card-facts")).not.toContainText("viewers");
  await expect(c.getByTestId("room-card-facts")).toContainText("2/4");
  await expect(c.getByTestId("room-card-watch")).toHaveCount(0);

  await expect(d.getByTestId("room-card-facts")).toContainText("2/2 viewers");
  await expect(d.getByTestId("room-card-watch")).toHaveCount(0);

  // "Can watch": the rooms with a viewer's place free, the full one of players included.
  const chip = page.getByTestId("rooms-browser-can-watch").or(page.getByRole("button", { name: "Can watch" })).first();
  await expect(chip).toHaveAttribute("aria-pressed", "false");
  await chip.click();
  await expect(chip).toHaveAttribute("aria-pressed", "true");
  await expect(cards).toHaveCount(2);
  await expect(a).toHaveCount(1);
  await expect(b).toHaveCount(1);

  // Keyboard: the full room's Ask to watch is a button, reached and pressed with the keyboard.
  const watch = b.getByTestId("room-card-watch");
  await watch.focus();
  await expect(watch).toBeFocused();
  await page.keyboard.press("Enter");
  await page.getByTestId("room-notice-accept").click();
  const ways = page.getByTestId("rooms-ways");
  await expect(ways).toBeVisible();
  const browser = ways.getByTestId("rooms-join-browser");
  await expect(browser).toHaveText("Watch in this browser");
  await expect(browser).toHaveAttribute("href", /watch=2/);
  // Watching has no controller to hand to a PS5.
  await expect(ways.getByTestId("rooms-join-ps5")).toHaveCount(0);
  await expect(ways.getByTestId("rooms-join-app")).toHaveAttribute("href", /watch%3D2|watch=2/);
});

/** A standard-mapping controller the test presses: window.__pad.buttons[i] = 1. */
async function fakeController(page: Page) {
  await page.addInitScript(() => {
    const state = { buttons: new Array(17).fill(0) as number[], axes: [0, 0, 0, 0] };
    (window as unknown as { __pad: typeof state }).__pad = state;
    navigator.getGamepads = () =>
      [
        {
          id: "Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 0ce6)",
          index: 0,
          connected: true,
          mapping: "standard",
          timestamp: performance.now(),
          axes: [...state.axes],
          buttons: state.buttons.map((v) => ({ pressed: v > 0.5, touched: v > 0, value: v })),
          vibrationActuator: null,
        },
      ] as unknown as (Gamepad | null)[];
  });
}

const press = (page: Page, i: number, v: number) =>
  page.evaluate(([i, v]) => ((window as unknown as { __pad: { buttons: number[] } }).__pad.buttons[i] = v), [i, v]);

/** The guest page as the engine serves it, this browser staying in the browser, the engine's
 *  preview saying the room takes viewers. */
async function serveJoinPage(page: Page) {
  const html = await built("engine/crates/ps5upload-engine/src/join_page.html");
  await page.route("**/join", (route) => route.fulfill({ contentType: "text/html", body: html }));
  await page.route("**/api/join/preview", (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify({ proto: 2, caps: ["rooms", "viewers"], room: { viewers: [0, 2] } }) }),
  );
  await page.addInitScript(() => localStorage.setItem("ps5upload.openIn", "browser"));
}

/** One second of 320x240 H.264 as the engine forwards it (kind 0 header, kind 1 frames). */
async function makeStream(page: Page): Promise<number[][]> {
  return page.evaluate(async () => {
    const aus: Uint8Array[] = [];
    const enc = new VideoEncoder({
      output: (c) => {
        const d = new Uint8Array(c.byteLength);
        c.copyTo(d);
        aus.push(d);
      },
      error: (e) => {
        throw e;
      },
    });
    enc.configure({ codec: "avc1.42001f", width: 320, height: 240, framerate: 30, avc: { format: "annexb" } });
    const cv = new OffscreenCanvas(320, 240);
    const g = cv.getContext("2d")!;
    for (let i = 0; i < 30; i++) {
      g.fillStyle = `hsl(${i * 12}, 80%, 50%)`;
      g.fillRect(0, 0, 320, 240);
      const f = new VideoFrame(cv, { timestamp: Math.round((i * 1e6) / 30) });
      enc.encode(f, { keyFrame: i === 0 });
      f.close();
    }
    await enc.flush();
    const first = aus[0];
    let idr = 0;
    for (let i = 0; i + 3 < first.length; i++) {
      if (first[i] === 0 && first[i + 1] === 0 && first[i + 2] === 1 && (first[i + 3] & 0x1f) === 5) {
        idr = i > 0 && first[i - 1] === 0 ? i - 1 : i;
        break;
      }
    }
    const msg = (kind: number, d: Uint8Array) => [kind, ...d];
    return [msg(0, first.subarray(0, idr)), msg(1, first.subarray(idr)), ...aus.slice(1).map((a) => msg(1, a))];
  });
}

const WATCHING = { paused: false, why: null, talk: false };

test("a friend's browser watches: no controller, paused and resumed, then given a seat", async ({ page }) => {
  await fakeController(page);
  await serveJoinPage(page);
  const hellos: Array<Record<string, unknown>> = [];
  const texts: Array<Record<string, unknown>> = [];
  const frames: number[][] = [];
  const sockets: WebSocketRoute[] = [];
  let stream: number[][] = [];
  let allow: () => void = () => {};
  await page.routeWebSocket(/\/api\/join\/ws/, (ws) => {
    sockets.push(ws);
    ws.onMessage((m) => {
      if (typeof m !== "string") {
        frames.push([...m]);
        return;
      }
      const v = JSON.parse(m) as { hello?: Record<string, unknown>; ping?: number };
      if (v.ping !== undefined) return void ws.send(JSON.stringify({ pong: v.ping }));
      if (!v.hello) return void texts.push(v);
      hellos.push(v.hello);
      const joined = () => {
        ws.send(JSON.stringify({ stage: "joined", role: "viewer", player: 0, token: "TOKEN-V", hevc: false, viewer: WATCHING }));
        ws.send(JSON.stringify({ status: { player: 0, role: "viewer", viewer: WATCHING, state: "watching", rtt_ms: 12, host: "Ann" } }));
        for (const f of stream) ws.send(Buffer.from(f));
      };
      if (v.hello.resume === "TOKEN-V") setTimeout(joined, 800);
      else {
        ws.send(JSON.stringify({ stage: "asking" }));
        allow = joined;
      }
    });
  });
  const say = (m: object) => sockets[sockets.length - 1].send(JSON.stringify(m));
  /** Nothing a player sends: no pad frame, no keyframe ask, no ready, no release, no mic. */
  const playerTexts = () => texts.filter((t) => "keyframe" in t || "ready" in t || "release" in t || "mic" in t);

  await page.goto("/", { waitUntil: "domcontentloaded" });
  stream = await makeStream(page);
  await page.goto(`/join#i=${INVITE}&n=Ann`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("join-name").fill("Ben");
  // The engine's preview lists "viewers" and the room takes some: Ask to watch is offered.
  const watchBtn = page.getByTestId("join-watch");
  await expect(watchBtn).toHaveText("Ask to watch", { timeout: 30_000 });
  await watchBtn.click();
  await expect(page.getByTestId("join-stage")).toHaveText("You asked to watch. Waiting for Ann to let you in", { timeout: 30_000 });
  expect(hellos[0]).toMatchObject({ name: "Ben", invite: INVITE, role: "viewer" });
  expect(hellos[0].caps).toContain("viewers");

  allow();
  await expect(page.getByTestId("join-watching")).toContainText("Watching");
  await expect(page.getByTestId("join-stage-view")).toHaveAttribute("data-role", "viewer");
  await expect(page.getByTestId("join-player")).toHaveCount(0);
  await expect(page.getByTestId("join-pad")).toHaveCount(0);
  await expect(page.getByTestId("join-check-open")).toHaveCount(0);
  await expect(page.getByTestId("rp-touch")).toHaveCount(0);
  await expect(page.getByTestId("join-guide")).toHaveCount(0);
  await expect(page.getByTestId("join-picking")).toHaveCount(0);
  // The picture comes all the same.
  await expect.poll(() => page.getByTestId("watch-canvas").evaluate((c) => (c as HTMLCanvasElement).width)).toBe(320);
  await expect(page.getByTestId("join-watch-wait")).toHaveCount(0);

  // A controller held and keys pressed: nothing leaves the page.
  await press(page, 0, 1);
  await page.getByTestId("join-stage-view").click({ position: { x: 5, y: 200 } });
  for (const key of ["ArrowUp", "KeyX", "Enter", "Space"]) await page.keyboard.press(key);
  await page.waitForTimeout(1_000);
  await press(page, 0, 0);
  expect(frames).toEqual([]);
  expect(playerTexts()).toEqual([]);

  // Paused to keep the game smooth, then by the host; it comes back by itself.
  say({ viewer: { paused: true, why: "players", talk: false } });
  await expect(page.getByTestId("join-watch-paused")).toHaveText("Paused to keep the game smooth for the players. It resumes by itself.");
  say({ viewer: { paused: true, why: "host", talk: false } });
  await expect(page.getByTestId("join-watch-paused")).toHaveText("Ann paused your picture.");
  say({ viewer: WATCHING });
  await expect(page.getByTestId("join-watch-paused")).toHaveCount(0);

  // Asks for a seat: the ask goes, the answer is said (and read out: a status line).
  const ask = page.getByTestId("join-seat-ask");
  await ask.focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => texts.some((t) => t.seat_ask === true)).toBe(true);
  say({ seat_ask: { ok: false, why: "full" } });
  await expect(page.getByTestId("join-role-note")).toHaveText("No seat is free right now.");
  await expect(page.getByTestId("join-role-note")).toHaveAttribute("role", "status");
  say({ seat_ask: { ok: true, shown_s: 120 } });
  await expect(page.getByTestId("join-role-note")).toHaveText("Asked for a seat");
  await expect(ask).toBeDisabled();
  expect(frames).toEqual([]);

  // The host gives them a seat: the player's view, on the same connection, and the controller plays.
  say({ role: { role: "player", player: 3, was: 0 } });
  await expect(page.getByTestId("join-role-note")).toHaveText("You have a seat now: Player 3");
  await expect(page.getByTestId("join-player")).toHaveText("You are Player 3");
  await expect(page.getByTestId("join-stage-view")).toHaveAttribute("data-role", "player");
  await expect(page.getByTestId("join-watching")).toHaveCount(0);
  await press(page, 0, 1);
  await expect.poll(() => frames.some((f) => f[5] === 1)).toBe(true);
  await press(page, 0, 0);
  expect(sockets).toHaveLength(1);

  // Moved back to watching: the controller is off again.
  say({ role: { role: "viewer", player: 0, was: 3 }, viewer: WATCHING });
  await expect(page.getByTestId("join-role-note")).toHaveText("You're watching now. Your controller is off.");
  await expect(page.getByTestId("join-watching")).toBeVisible();
  await page.waitForTimeout(300);
  const n = frames.length;
  await press(page, 0, 1);
  await page.waitForTimeout(800);
  await press(page, 0, 0);
  expect(frames.length).toBe(n);

  // The network drops: back in with the token, still watching, still sending nothing.
  await sockets[0].close();
  await expect(page.getByTestId("join-reconnecting")).toBeVisible();
  await expect(page.getByTestId("join-reconnecting")).toHaveCount(0, { timeout: 10_000 });
  expect(hellos[hellos.length - 1]).toMatchObject({ resume: "TOKEN-V" });
  await expect(page.getByTestId("join-watching")).toBeVisible();
  await press(page, 0, 1);
  await page.waitForTimeout(800);
  await press(page, 0, 0);
  expect(frames.length).toBe(n);
  expect(playerTexts()).toEqual([]);
});

test.describe("a friend's phone", () => {
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true });

  test("watching shows no on-screen controller", async ({ page }) => {
    await serveJoinPage(page);
    let ws: WebSocketRoute | null = null;
    const frames: number[] = [];
    await page.routeWebSocket(/\/api\/join\/ws/, (s) => {
      ws = s;
      s.onMessage((m) => {
        if (typeof m !== "string") return void frames.push(m.length);
        const v = JSON.parse(m) as { hello?: Record<string, unknown> };
        if (v.hello) {
          s.send(JSON.stringify({ stage: "joined", role: "viewer", player: 0, token: "T", hevc: false, viewer: WATCHING }));
        }
      });
    });
    await page.goto(`/join#i=${INVITE}&n=Ann`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("join-name").fill("Ben");
    await page.getByTestId("join-watch").click({ timeout: 30_000 });
    await expect(page.getByTestId("join-watching")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("join-watch-wait")).toHaveText("Waiting for the picture…");
    await expect(page.getByTestId("rp-touch")).toHaveCount(0);
    await page.getByTestId("join-stage-view").tap({ position: { x: 400, y: 200 } });
    await page.waitForTimeout(500);
    expect(ws).not.toBeNull();
    expect(frames).toEqual([]);
  });
});
