import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { createServer as netServer, type AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { serveSite } from "./fixtures/site";

// "Play from another device" the whole way on this computer: the real hub binary (ps5upload-hub:
// `/self/find`, `scode`, room codes), the engine's test build with a pretend PS5
// (join_self_tests.rs e2e_self_play_fixture, the fakes its own tests use), the website's pages
// (site/) from a local server in a Tesla's browser (its user agent, 1920x1200), and the app in a
// browser. The page reaches the engine peer to peer over WebRTC, introduced by the hub.
//
//   /car → code → the engine wakes the PS5 and starts Play with no home page open → playing →
//   leave → Play at home ends after its wait; remembered → straight in the same way; the host
//   already playing; a failed start, the passcode; /car → Join a room → let in as player and
//   viewer; Full screen; the app's "Play on this device" with a code, then remembered.
//
// Needs cargo, so it runs only when asked: PS5UPLOAD_E2E_INTERNET=1 npx playwright test
// play-pages-live. PS5UPLOAD_SHOTS=<dir> saves the live states in English, German and Arabic at
// three sizes. (The engine's test build waits 2 s, not 60, before it ends Play nobody is on.)

const RUN = !!process.env.PS5UPLOAD_E2E_INTERNET;
const SHOTS = process.env.PS5UPLOAD_SHOTS || "";
const ENGINE_DIR = fileURLToPath(new URL("../../engine/", import.meta.url));
const TESLA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 Tesla/2026.26";
const CAR = { width: 1920, height: 1200 };

test.describe.configure({ mode: "default" });
test.use({
  actionTimeout: 20_000,
  // PS5UPLOAD_E2E_LOOPBACK=1: where the system keeps test programs off the local network, the page
  // and the engine meet on loopback (which a browser leaves out unless told).
  ...(process.env.PS5UPLOAD_E2E_LOOPBACK ? { launchOptions: { args: ["--mute-audio", "--allow-loopback-in-peer-connection"] } } : {}),
});
test.skip(
  !RUN,
  "starts the real hub and the engine's test build: PS5UPLOAD_E2E_INTERNET=1",
);

const children: ChildProcess[] = [];
let site: Server;
let siteOrigin = "";
let hubPort = 0;
let engine = "";
let consoleAddr = "";
let engineLog = "";
/** Every Full screen trip's YouTube address, as the page asked for it. */
const trips: string[] = [];
/** A different client address for each context (the hub counts code lookups per client). */
let clientN = 1;

function cargo(args: string[]): string {
  const r = spawnSync("cargo", args, {
    cwd: ENGINE_DIR,
    encoding: "utf8",
    maxBuffer: 256 << 20,
    env: {
      ...process.env,
      CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS ?? "4",
    },
  });
  if (r.status !== 0)
    throw new Error(
      `cargo ${args.join(" ")} failed:\n${r.stderr.slice(-4000)}`,
    );
  return r.stdout;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = netServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

function waitLine(
  child: ChildProcess,
  re: RegExp,
  ms: number,
): Promise<RegExpMatchArray> {
  return new Promise((resolve, reject) => {
    let buf = "";
    const t = setTimeout(
      () => reject(new Error(`no ${re} in ${ms} ms:\n${buf.slice(-2000)}`)),
      ms,
    );
    child.stdout?.on("data", (d: Buffer) => {
      buf += d.toString();
      const m = re.exec(buf);
      if (m) {
        clearTimeout(t);
        resolve(m);
      }
    });
    child.once("exit", (code) => {
      clearTimeout(t);
      reject(new Error(`exited ${code}:\n${buf.slice(-2000)}`));
    });
  });
}

async function api(
  path: string,
  body?: unknown,
): Promise<Record<string, unknown>> {
  const r = await fetch(`${engine}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers:
      body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status} ${await r.text()}`);
  return (await r.json()) as Record<string, unknown>;
}

type SelfView = {
  code: { code: string; display: string } | null;
  active: { name: string; connected: boolean } | null;
  devices: Array<{ id: string; name: string }>;
};
const selfView = async () =>
  (await api(`/api/join/self?addr=${consoleAddr}`)) as unknown as SelfView;
const newCode = async () =>
  (
    (await api("/api/join/self/code", {
      addr: consoleAddr,
    })) as unknown as SelfView
  ).code!.display;
const live = async (on: boolean) =>
  void (await fetch(`${engine}/e2e/live`, {
    method: "POST",
    body: on ? "1" : "0",
  }));

type RoomState = {
  pending?: Array<{ id: number; name: string }>;
  invite?: { code?: string } | null;
  guests?: Array<{ name: string; player: number; state: string }>;
};
const roomState = async () =>
  (await api(`/api/join?addr=${consoleAddr}`)) as RoomState;

test.beforeAll(async () => {
  if (!RUN) return;
  test.setTimeout(30 * 60_000);
  cargo(["build", "-p", "ps5upload-hub"]);
  const exe = cargo([
    "test",
    "-p",
    "ps5upload-engine",
    "--lib",
    "--no-run",
    "--message-format=json",
  ])
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .map(
      (l) =>
        JSON.parse(l) as {
          reason?: string;
          target?: { name?: string };
          executable?: string | null;
        },
    )
    .find(
      (m) =>
        m.reason === "compiler-artifact" &&
        m.target?.name === "ps5upload_engine" &&
        m.executable,
    )?.executable;
  if (!exe) throw new Error("no engine test binary");

  // The website as GitHub Pages serves it; its hub.json names the local hub.
  ({ server: site, origin: siteOrigin } = await serveSite(() => `127.0.0.1:${hubPort}`));

  // The hub: only this page's origin, and this computer as a trusted proxy (each test context says
  // its own client address, so code lookups are counted per context as per car).
  hubPort = await freePort();
  const hub = spawn(
    process.env.PS5UPLOAD_E2E_HUB_BIN ||
      `${ENGINE_DIR}target/debug/ps5upload-hub`,
    [],
    {
      env: {
        ...process.env,
        HUB_HTTP_LISTEN: `127.0.0.1:${hubPort}`,
        HUB_ALLOWED_ORIGINS: siteOrigin,
        HUB_TRUSTED_PROXIES: "127.0.0.1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  children.push(hub);
  await expect
    .poll(
      async () =>
        (
          await fetch(`http://127.0.0.1:${hubPort}/health`)
            .then((r) => r.text())
            .catch(() => "")
        ).trim(),
      { timeout: 15_000 },
    )
    .toBe("ok");

  const eng = spawn(
    exe,
    [
      "join::tests::self_play_tests::e2e_self_play_fixture",
      "--exact",
      "--ignored",
      "--nocapture",
    ],
    {
      env: {
        ...process.env,
        PS5UPLOAD_E2E_HUB: `ws://127.0.0.1:${hubPort}/ws`,
        PS5UPLOAD_E2E_LOBBY: "1",
        RUST_LOG: "debug",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  children.push(eng);
  eng.stdout?.on("data", (d: Buffer) => (engineLog += d.toString()));
  eng.stderr?.on("data", (d: Buffer) => (engineLog += d.toString()));
  const m = await waitLine(eng, /E2E_ENGINE=(\S+) E2E_CONSOLE=(\S+)/, 120_000);
  engine = m[1];
  consoleAddr = m[2];
});

test.afterAll(async () => {
  if (process.env.PS5UPLOAD_E2E_LOG) writeFileSync(process.env.PS5UPLOAD_E2E_LOG, engineLog);
  if (engine)
    await fetch(`${engine}/e2e/stop`, { method: "POST" }).catch(() => {});
  for (const c of children) {
    // By PID: the processes this spec started, nothing else.
    if (c.pid && c.exitCode === null) process.kill(c.pid, "SIGTERM");
  }
  await new Promise<void>((r) => (site ? site.close(() => r()) : r()));
});

/** A car: Tesla's browser at 1920x1200 (or `size`), its own client address, the hub's https
 *  address answered by the local hub, and Full screen's YouTube trip stubbed (straight back). */
async function car(
  browser: Browser,
  size = CAR,
  ua = TESLA,
): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({
    viewport: size,
    // A car's browser has its address bar: the page is shorter than the screen.
    ...(ua === TESLA ? { screen: { width: size.width, height: size.height + 80 } } : {}),
    userAgent: ua,
    hasTouch: true,
    extraHTTPHeaders: { "x-forwarded-for": `10.88.${clientN++}.1` },
  });
  await routeHub(ctx);
  const page = await ctx.newPage();
  page.on("console", (m) => {
    if (/\[me\]|\[join\]/.test(m.text())) engineLog += `\n[page] ${m.text()}`;
  });
  return { ctx, page };
}

/** The hub's https address answered by the local hub, and Full screen's YouTube trip stubbed
 *  (straight back, as if Go to Site was tapped). */
async function routeHub(ctx: BrowserContext) {
  await ctx.route(`https://127.0.0.1:${hubPort}/**`, async (route) => {
    const u = new URL(route.request().url());
    const r = await route.fetch({
      url: `http://127.0.0.1:${hubPort}${u.pathname}${u.search}`,
    });
    await route.fulfill({ response: r });
  });
  await ctx.route("https://www.youtube.com/redirect**", async (route) => {
    const url = route.request().url();
    trips.push(url);
    const back = new URL(url).searchParams.get("q") ?? "";
    await route.fulfill({ status: 302, headers: { location: back } });
  });
}

async function enterCode(page: Page, code: string) {
  await page.getByTestId("car-mine").click();
  await page.getByTestId("me-code-input").fill(code.toLowerCase());
  await page.getByTestId("me-code-go").click();
}

const plan = async (p: object) =>
  void (await fetch(`${engine}/e2e/plan`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(p) }));
const started = async () => (await (await fetch(`${engine}/e2e/starts`)).json()) as { starts: string[]; released: string[] };
const kept = (page: Page) => page.evaluate(() => localStorage.getItem("ps5upload.self.v1"));
/** The game's buttons on show, then Leave. */
async function leaveGame(page: Page) {
  await page.mouse.move(900, 600);
  await page.mouse.move(940, 640);
  await page.getByTestId("join-leave").click();
}

test("a hub from before codes: the host's card and the car's page both say codes aren't available", async ({ browser }) => {
  test.skip(!process.env.PS5UPLOAD_E2E_OLD_HUB, "with PS5UPLOAD_E2E_HUB_BIN=<an older hub>, PS5UPLOAD_E2E_OLD_HUB=1");
  const made = await newCode();
  await expect.poll(async () => ((await selfView()) as { why?: string }).why, { timeout: 20_000 }).toBe("hub_old");
  const { ctx, page } = await car(browser);
  await page.goto(`${siteOrigin}/me`);
  await page.getByTestId("me-code-input").fill(made);
  await page.getByTestId("me-code-go").click();
  await expect(page.getByTestId("me-code-error")).toBeVisible({ timeout: 30_000 });
  await ctx.close();
});

test("the car starts Play at home itself, with no home page open; Play ends after it left; remembered, straight in again", async ({ browser }) => {
  test.setTimeout(240_000);
  await live(false);
  await plan({ waking_ms: 1500, starting_ms: 1500 });
  const before = await started();
  const { ctx, page } = await car(browser);
  await page.goto(`${siteOrigin}/car`);
  await enterCode(page, await newCode());
  // Each step is said, with the PS5's name.
  await expect(page.getByTestId("me-step-line")).toHaveText("Waking Living room PS5…", { timeout: 45_000 });
  await expect(page.getByTestId("me-step-line")).toHaveText("Starting Play on Living room PS5…", { timeout: 10_000 });
  await expect(page.getByTestId("me-remember")).toBeVisible({ timeout: 45_000 });
  await expect(page.getByTestId("join-owner")).toBeVisible();
  expect((await started()).starts).toHaveLength(before.starts.length + 1);
  expect((await selfView()).active?.name).toBe("Tesla");
  // The code was single use.
  expect((await selfView()).code).toBeNull();
  // A drop and back: the same place, no new start.
  await page.reload();
  await expect(page.getByTestId("join-owner")).toBeVisible({ timeout: 45_000 });
  expect((await started()).starts).toHaveLength(before.starts.length + 1);
  // Leaving for good: Play at home goes on for a while, then ends by itself.
  await leaveGame(page);
  await expect(page.getByTestId("car-home")).toBeVisible({ timeout: 10_000 });
  await expect.poll(async () => (await started()).released.length, { timeout: 15_000 }).toBe(before.released.length + 1);
  expect((await selfView()).active).toBeNull();

  // Again, and this time Remember: the engine keeps the device, this browser its secret.
  await enterCode(page, await newCode());
  await page.getByTestId("me-remember-yes").click({ timeout: 60_000 });
  await expect.poll(() => kept(page), { timeout: 15_000 }).not.toBeNull();
  await expect(page.getByTestId("me-remember")).toHaveCount(0);
  const dev = JSON.parse((await kept(page))!) as { secret: string; consoles: Array<{ name: string }> };
  expect(dev.consoles.map((c) => c.name)).toEqual(["Living room PS5", "Bedroom PS5"]);
  const whole = JSON.stringify(await selfView());
  expect(whole).not.toContain(dev.secret);
  expect(JSON.stringify(dev)).not.toContain("10.77.");
  await leaveGame(page);
  await expect.poll(async () => (await started()).released.length, { timeout: 15_000 }).toBe(before.released.length + 2);

  // Remembered: from /play, one press, no code; Play starts at home the same way.
  await page.goto(`${siteOrigin}/play`);
  await expect(page.getByTestId("me-ps5")).toHaveCount(2, { timeout: 20_000 });
  await page.getByTestId("me-play").first().click();
  await expect(page.getByTestId("join-owner")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId("me-remember")).toHaveCount(0);
  expect((await started()).starts).toHaveLength(before.starts.length + 3);
  // The host ends it: said plainly, and the device stays remembered.
  await api("/api/join/self/end", { addr: consoleAddr });
  await expect(page.getByTestId("join-ended-text")).toHaveText("Playing here was ended in PS5Upload at home.", { timeout: 10_000 });
  expect((await selfView()).devices).toHaveLength(1);
  await ctx.close();
});

test("the host already plays: joined as it is, never started again or ended", async ({ browser }) => {
  test.setTimeout(120_000);
  await live(true);
  const before = await started();
  const { ctx, page } = await car(browser);
  await page.goto(`${siteOrigin}/car`);
  await enterCode(page, await newCode());
  await page.getByTestId("me-remember-no").click({ timeout: 45_000 });
  await expect(page.getByTestId("join-owner")).toBeVisible();
  await leaveGame(page);
  await page.waitForTimeout(4000);
  const after = await started();
  expect([after.starts.length, after.released.length]).toEqual([before.starts.length, before.released.length]);
  await ctx.close();
});

test("a start that fails says why, the same code works after Try again, and the PS5's passcode is asked here", async ({ browser }) => {
  test.setTimeout(150_000);
  await live(false);
  // (Three starts in five minutes at most, and the first test used them: the window is the
  // engine's own, so this test asks for a clean one.)
  await fetch(`${engine}/e2e/clean`, { method: "POST" });
  await plan({ end: "wake_failed" });
  const { ctx, page } = await car(browser);
  await page.goto(`${siteOrigin}/car`);
  await enterCode(page, await newCode());
  await expect(page.getByTestId("me-step-line")).toHaveText("Living room PS5 didn't answer. It must be on or in rest mode, and online at home.", { timeout: 45_000 });
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/me-step-failed-car-en.png` });
  await plan({ passcode: "2468" });
  await page.getByTestId("me-step-again").click();
  await expect(page.getByTestId("me-passcode")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("me-passcode")).toHaveAttribute("type", "text");
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/me-step-passcode-car-en.png` });
  await page.getByTestId("me-passcode").fill("1111");
  await page.getByTestId("me-passcode-go").click();
  await expect(page.getByTestId("me-step")).toContainText("That passcode wasn't right", { timeout: 10_000 });
  await page.getByTestId("me-passcode").fill("2468");
  await page.getByTestId("me-passcode-go").click();
  await expect(page.getByTestId("join-owner")).toBeVisible({ timeout: 45_000 });
  // Not in a time stamp: those hit any four digits sooner or later.
  expect(engineLog.replace(/\bts=\d+/g, "ts=")).not.toContain("2468");
  await ctx.close();
});

test("one device at a time: a second one asks first; a forgotten one goes back to the code", async ({ browser }) => {
  test.setTimeout(180_000);
  await live(true);
  const a = await car(browser);
  await a.page.goto(`${siteOrigin}/car`);
  await enterCode(a.page, await newCode());
  await a.page.getByTestId("me-remember-yes").click({ timeout: 45_000 });
  await expect.poll(() => kept(a.page), { timeout: 15_000 }).not.toBeNull();
  const b = await car(browser, { width: 1440, height: 900 }, undefined);
  await b.page.goto(`${siteOrigin}/me`);
  await b.page.getByTestId("me-code-input").fill(await newCode());
  await b.page.getByTestId("me-code-go").click();
  await expect(b.page.getByTestId("me-step-line")).toHaveText("Tesla is playing now. Play here instead?", { timeout: 45_000 });
  if (SHOTS) await b.page.screenshot({ path: `${SHOTS}/me-step-take-desktop-en.png` });
  await b.page.getByTestId("me-step-again").click();
  await expect(b.page.getByTestId("join-owner")).toBeVisible({ timeout: 45_000 });
  await expect(a.page.getByTestId("join-ended-text")).toHaveText("Play moved to your other device.", { timeout: 10_000 });
  await b.ctx.close();
  // Forgotten at home: said, and a code is needed again.
  const id = (JSON.parse((await kept(a.page))!) as { device: string }).device;
  await api("/api/join/self/forget", { id });
  await a.page.goto(`${siteOrigin}/car`);
  await a.page.getByTestId("car-mine").click();
  await expect(a.page.getByTestId("me-code-error")).toContainText("no longer remembers this device", { timeout: 45_000 });
  expect(await kept(a.page)).toBeNull();
  await a.page.getByTestId("me-code-input").fill("00000-00000");
  await a.page.getByTestId("me-code-go").click();
  await expect(a.page.getByTestId("me-code-error")).toHaveText(/That code didn't work\. \d+ tr(y|ies) left\./, { timeout: 20_000 });
  await a.ctx.close();
});

test("Join a room from the car: the room code, the ask, let in, playing; Full screen and back into the room", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  await live(true);
  await api("/api/join/open", { addr: consoleAddr });
  await api("/api/join/room", {
    addr: consoleAddr,
    visibility: "public",
    name: "Car test room",
    public_ok: true,
  });
  await expect
    .poll(async () => (await roomState()).invite?.code ?? "", {
      timeout: 30_000,
    })
    .toMatch(/^[A-Z0-9]{6}$/);
  const roomCode = (await roomState()).invite!.code!;
  const { ctx, page } = await car(browser);
  await page.goto(`${siteOrigin}/car`);
  await page.getByTestId("car-room").click();
  await page.getByTestId("car-room-code-input").fill(roomCode.toLowerCase());
  // The room's card reaches the hub's list a moment after it opens: try until the hub knows it.
  await expect
    .poll(
      async () => {
        await page.getByTestId("car-room-code-go").click({ timeout: 10_000 });
        return page
          .getByTestId("join-name-step")
          .or(page.getByTestId("car-room-code-error"))
          .first()
          .getAttribute("data-testid", { timeout: 15_000 });
      },
      { timeout: 60_000, intervals: [3000] },
    )
    .toBe("join-name-step");
  // The room's code is in the fragment (never sent to a server), the trip keeps it on the device.
  expect(new URL(page.url()).hash).toContain("lobby=");
  const tripsBefore = trips.length;
  await page.getByTestId("join-tesla-full").click();
  await expect.poll(() => trips.length).toBe(tripsBefore + 1);
  const trip = trips[trips.length - 1];
  expect(trip).not.toContain("%23");
  expect(trip).not.toContain(roomCode);
  await expect(page.getByTestId("join-name-step")).toBeVisible({
    timeout: 30_000,
  });
  expect(new URL(page.url()).hash).toContain("lobby=");

  const look = async (n: string) => {
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/${n}-car-en.png` });
  };
  // Cancel goes to the car's home, not the website's Rooms list; Back returns to the room.
  await page.getByTestId("join-cancel").click();
  await expect(page.getByTestId("car-home")).toBeVisible({ timeout: 20_000 });
  await page.goBack();
  await expect(page.getByTestId("join-name-step")).toBeVisible({ timeout: 20_000 });
  // Sized for a car's screen.
  expect((await page.getByTestId("join-go").boundingBox())!.height).toBeGreaterThanOrEqual(60);
  await page.getByTestId("join-name").fill("Car");
  await look("car-room-name");
  await page.getByTestId("join-go").click();
  const accept = page.getByRole("button", { name: "I understand" });
  await expect(accept.or(page.getByTestId("join-waiting")))
    .toBeVisible({ timeout: 15_000 })
    .catch(() => {});
  if (await accept.isVisible()) await accept.click();
  await expect
    .poll(async () => (await roomState()).pending?.[0]?.name, {
      timeout: 45_000,
    })
    .toBe("Car");
  await look("car-room-asking");
  await api("/api/join/decide", {
    id: (await roomState()).pending![0].id,
    allow: true,
  });
  await expect(page.getByTestId("join-player")).toHaveText("You are Player 2", {
    timeout: 45_000,
  });
  await look("car-room-playing");
  // Leave, then ask to watch instead: let in as a viewer, with no controller.
  await page.mouse.move(900, 600);
  await page.mouse.move(940, 640);
  await page.getByTestId("join-leave").click();
  await expect(page.getByTestId("join-name-step")).toBeVisible({ timeout: 20_000 });
  // Their own name is free again once the leave has arrived.
  await expect
    .poll(async () => (await roomState()).guests?.find((g) => g.name === "Car")?.state ?? "left", { timeout: 10_000 })
    .toBe("left");
  await page.getByTestId("join-watch").click();
  await expect
    .poll(async () => (await roomState()).pending?.[0]?.name, { timeout: 45_000 })
    .toBe("Car");
  await api("/api/join/decide", { id: (await roomState()).pending![0].id, allow: true });
  await expect(page.getByTestId("join-watching")).toBeVisible({ timeout: 45_000 });
  await api("/api/join/close?confirm_friends=1", { addr: consoleAddr });
  await ctx.close();
});

/** A moving H.264 picture on the pretend console's stream, as the engine forwards it
 *  (`[kind, key, ...data]`), looped until the returned function is called. */
async function picture(page: Page): Promise<() => void> {
  const msgs = await page.evaluate(async () => {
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
    enc.configure({ codec: "avc1.42001f", width: 640, height: 360, framerate: 30, avc: { format: "annexb" } });
    const cv = new OffscreenCanvas(640, 360);
    const g = cv.getContext("2d")!;
    for (let i = 0; i < 30; i++) {
      const sky = g.createLinearGradient(0, 0, 0, 360);
      sky.addColorStop(0, "#1d4ed8");
      sky.addColorStop(1, "#f59e0b");
      g.fillStyle = sky;
      g.fillRect(0, 0, 640, 360);
      g.fillStyle = "#14532d";
      g.fillRect(0, 260, 640, 100);
      g.fillStyle = "#fff";
      g.fillRect(40 + i * 15, 210, 40, 50);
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
    return [[0, 1, ...first.subarray(0, idr)], [1, 1, ...first.subarray(idr)], ...aus.slice(1).map((a) => [1, 0, ...a])];
  });
  let on = true;
  void (async () => {
    while (on)
      for (const m of msgs) {
        if (!on) return;
        await fetch(`${engine}/e2e/stream`, { method: "POST", body: new Uint8Array(m) }).catch(() => {});
        await new Promise((r) => setTimeout(r, 33));
      }
  })();
  return () => {
    on = false;
  };
}

// ── The live states, looked at: English, German and Arabic; car, computer, phone ────────────────

const SIZES = [
  { name: "car", width: 1920, height: 1200, ua: TESLA },
  { name: "desktop", width: 1440, height: 900, ua: undefined },
  {
    name: "phone",
    width: 390,
    height: 844,
    ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  },
] as const;

/** A picture is on show in the player. */
const pictured = (page: Page) =>
  expect
    .poll(() => page.evaluate(() => [...document.querySelectorAll("video, canvas")].some((v) => (v instanceof HTMLVideoElement ? v.videoWidth > 0 && v.currentTime > 0 : (v as HTMLCanvasElement).width > 300))), { timeout: 25_000 })
    .toBe(true);

test("Full screen in a game in the car: what the page can do is measured, then YouTube's way is offered, once", async ({ browser }) => {
  test.setTimeout(180_000);
  await new Promise((r) => setTimeout(r, 30_000));
  await live(true);
  // The bar takes 80 px of the car's screen.
  const ctx = await browser.newContext({
    viewport: { width: 1920, height: 1120 },
    screen: { width: 1920, height: 1200 },
    userAgent: TESLA,
    hasTouch: true,
    extraHTTPHeaders: { "x-forwarded-for": `10.88.${clientN++}.1` },
  });
  await routeHub(ctx);
  const page = await ctx.newPage();
  page.on("console", (m) => m.text().startsWith("[full]") && console.info(m.text()));
  await page.goto(`${siteOrigin}/car`);
  await page.getByTestId("car-bar-no").click({ timeout: 20_000 });
  await enterCode(page, await newCode());
  await page.getByTestId("me-remember-no").click({ timeout: 60_000 });
  const stop = await picture(page);
  await pictured(page);
  // The picture has the whole page: the buttons, the handle and the delay lie over it.
  const fit = await page.evaluate(() => {
    const v = [...document.querySelectorAll<HTMLElement>("video, canvas")].find((e) => e.getClientRects().length > 0)!;
    const r = v.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height, vw: innerWidth, vh: innerHeight };
  });
  expect([fit.x, fit.y, fit.w, fit.h]).toEqual([0, 0, fit.vw, fit.vh]);
  await page.mouse.move(700, 500);
  await page.mouse.move(760, 520);
  await page.getByTestId("join-full").click();
  const card = page.getByTestId("tesla-full");
  await expect(card).toBeVisible({ timeout: 10_000 });
  await expect(card).toContainText("On YouTube's page, tap Go to Site.");
  expect(await page.evaluate(() => document.fullscreenElement)).toBeNull();
  await expect(card.getByTestId("car-trouble")).toBeVisible();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/full-screen-card-car-en.png` });
  // The way out carries nothing of this page; back, it is the same game (its place was kept).
  const n = trips.length;
  await page.getByTestId("tesla-full-go").click();
  await expect.poll(() => trips.length).toBe(n + 1);
  expect(trips[n]).toBe(`https://www.youtube.com/redirect?q=${siteOrigin}/car/full/`);
  await expect(page.getByTestId("join-owner")).toBeVisible({ timeout: 45_000 });
  // The bar gone this time (the page grew): Full screen is the page's own, and no card.
  await page.mouse.move(700, 500);
  await page.mouse.move(760, 520);
  await page.evaluate(() => Object.defineProperty(window, "innerHeight", { configurable: true, get: () => (document.fullscreenElement ? 1200 : 1120) }));
  await page.getByTestId("join-full").click();
  await page.waitForTimeout(2500);
  await expect(page.getByTestId("tesla-full")).toHaveCount(0);
  stop();
  await ctx.close();
});

// ── The app as the other device ───────────────────────────────────────────────────────────────

test("the app's Play on this device: a code, playing, remembered, then straight in; nothing of the code leaves but its lookup id", async ({ page }) => {
  test.setTimeout(240_000);
  await new Promise((r) => setTimeout(r, 30_000));
  await live(false);
  await fetch(`${engine}/e2e/clean`, { method: "POST" });
  await plan({ waking_ms: 1500, starting_ms: 1500 });
  // The app in a browser, its own engine the fixture's (it joins for the page, over the hub).
  const asked: string[] = [];
  await page.route(
    (url) => url.pathname.startsWith("/api/"),
    async (route) => {
      const u = new URL(route.request().url());
      asked.push(`${u.pathname}${u.search} ${route.request().postData() ?? ""}`);
      if (!u.pathname.startsWith("/api/join/")) return route.fulfill({ contentType: "application/json", body: "{}" });
      const r = await route.fetch({ url: `${engine}${u.pathname}${u.search}` }).catch(() => null);
      return r ? route.fulfill({ response: r }) : route.abort();
    },
  );
  await page.addInitScript((e) => {
    const Real = window.WebSocket;
    window.WebSocket = class extends Real {
      constructor(url: string | URL, protocols?: string | string[]) {
        const u = new URL(url, location.href);
        super(u.pathname.startsWith("/api/") ? `${e.replace(/^http/, "ws")}${u.pathname}${u.search}` : url, protocols);
      }
    };
  }, engine);
  const look = async (n: string) => {
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/${n}-desktop-en.png` });
  };
  await page.setViewportSize({ width: 1440, height: 900 });
  // No PS5 in this app at all.
  await page.goto("/play?mode=device", { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("pfd-no-ps5")).toBeVisible({ timeout: 30_000 });
  await look("here-no-ps5");
  const code = await newCode();
  await page.getByTestId("here-code").fill(code.toLowerCase());
  await page.getByTestId("here-go").click();
  await expect(page.getByTestId("here-line")).toHaveText("Starting Play on Living room PS5…", { timeout: 45_000 });
  await look("here-starting");
  await expect(page.getByTestId("join-owner")).toBeVisible({ timeout: 60_000 });
  const stop = await picture(page);
  await expect(page.getByTestId("here-remember")).toBeVisible();
  await page.waitForTimeout(1500);
  await look("here-playing");
  await page.getByTestId("here-remember-yes").click();
  await expect.poll(() => kept(page), { timeout: 15_000 }).not.toBeNull();
  stop();
  await page.mouse.move(800, 500);
  await page.getByTestId("join-leave").click();
  // Remembered here: straight in, or forgotten.
  await expect(page.getByTestId("here-ready")).toContainText("Living room PS5", { timeout: 10_000 });
  await look("here-remembered");
  await page.getByTestId("here-play").click();
  await expect(page.getByTestId("join-owner")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId("here-remember")).toHaveCount(0);
  await page.mouse.move(800, 500);
  await page.getByTestId("join-leave").click();
  // A room code typed here goes to Rooms.
  await page.getByTestId("here-other").click();
  await page.getByTestId("here-code").fill("k7p2q9");
  await page.getByTestId("here-go").click();
  await expect(page.getByTestId("join-code")).toHaveValue(/K7P-?2Q9/i, { timeout: 10_000 });
  const plain = code.replace("-", "");
  for (const a of asked) expect(a.toUpperCase().replace(/-/g, "")).not.toContain(plain);
  expect(asked.some((a) => /^\/api\/join\/self\/find\?l=[\w-]{16} $/.test(a))).toBe(true);
});

for (const size of SIZES) {
  for (const lang of ["en", "de", "ar"] as const) {
    test(`live states at ${size.name}, ${lang}`, async ({ browser }) => {
      test.skip(!SHOTS, "screenshots only (PS5UPLOAD_SHOTS)");
      test.setTimeout(180_000);
      const tag = `${size.name}-${lang}`;
      const shot = (p: Page, n: string) => p.screenshot({ path: `${SHOTS}/${n}-${tag}.png` });
      const { ctx, page } = await car(browser, { width: size.width, height: size.height }, size.ua ?? "");
      // The engine takes 10 connections a minute from one address, and all of these are this
      // computer's.
      await new Promise((r) => setTimeout(r, 20_000));
      await live(false);
      await fetch(`${engine}/e2e/clean`, { method: "POST" });
      await plan({ waking_ms: 4000, starting_ms: 1000 });
      await page.goto(`${siteOrigin}/me/?lang=${lang}`);
      await page.getByTestId("me-code-input").fill((await newCode()).toLowerCase());
      await page.getByTestId("me-code-go").click();
      await expect(page.locator('[data-stage="waking"]')).toBeVisible({ timeout: 45_000 });
      await shot(page, "me-waking");
      await expect(page.getByTestId("me-remember")).toBeVisible({ timeout: 45_000 });
      await shot(page, "me-remember");
      await page.getByTestId("me-remember-no").click();
      const stop = await picture(page);
      await pictured(page);
      if (size.name === "phone") await page.touchscreen.tap(195, 300);
      else {
        await page.mouse.move(700, 500);
        await page.mouse.move(760, 520);
      }
      await page.waitForTimeout(400);
      await shot(page, "me-playing");
      // The on-screen controller has one layout in every language.
      if (size.name === "phone") {
        expect(await page.getByTestId("rp-touch").getAttribute("dir")).toBe("ltr");
      }
      stop();
      await api("/api/join/self/end", { addr: consoleAddr });
      await ctx.close();
    });
  }
}
