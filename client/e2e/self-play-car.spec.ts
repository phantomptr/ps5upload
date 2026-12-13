import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as netServer, type AddressInfo } from "node:net";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";

// The car's pages the whole way on this computer, in a Tesla's browser (its user agent, 1920x1200):
// the real hub binary (ps5upload-hub: `/self/find`, `scode`, room codes), the engine's test build
// with a pretend session (join_self_tests.rs e2e_self_play_fixture, the fakes its own tests use,
// no PS5), and the website's pages (site/) from a local server. The page reaches the engine peer to
// peer over WebRTC, introduced by the hub.
//
//   /car → Play my PS5 → code → playing as the host → Full screen's trip and back → Remember →
//   /car again → straight in (no code); and /car → Join a room → room code → asks → let in.
//
// Needs cargo, so it runs only when asked: PS5UPLOAD_E2E_INTERNET=1 npx playwright test
// self-play-car. PS5UPLOAD_SHOTS=<dir> saves the live states (connecting, waiting, the remember
// sheet, playing, the remembered way in) in English, German and Arabic at three sizes.

const RUN = !!process.env.PS5UPLOAD_E2E_INTERNET;
const SHOTS = process.env.PS5UPLOAD_SHOTS || "";
const ENGINE_DIR = fileURLToPath(new URL("../../engine/", import.meta.url));
const SITE_DIR = fileURLToPath(new URL("../../site/", import.meta.url));
const TESLA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 Tesla/2026.26";
const CAR = { width: 1920, height: 1200 };

test.describe.configure({ mode: "serial" });
test.use({ actionTimeout: 20_000 });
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
  guests?: Array<{ name: string; player: number }>;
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
  site = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    if (u.pathname === "/join/hub.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ hub: `127.0.0.1:${hubPort}` }));
      return;
    }
    let p = normalize(join(SITE_DIR, decodeURIComponent(u.pathname)));
    if (!p.startsWith(SITE_DIR)) {
      res.writeHead(403);
      res.end();
      return;
    }
    if (existsSync(p) && statSync(p).isDirectory()) p = join(p, "index.html");
    if (!existsSync(p)) {
      if (existsSync(join(p, "index.html"))) {
        res.writeHead(301, { location: `${u.pathname}/${u.search}` });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
      return;
    }
    const type =
      {
        ".html": "text/html; charset=utf-8",
        ".json": "application/json",
        ".png": "image/png",
        ".webmanifest": "application/manifest+json",
      }[extname(p)] ?? "application/octet-stream";
    res.writeHead(200, { "content-type": type });
    res.end(readFileSync(p));
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  siteOrigin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;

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
    userAgent: ua,
    hasTouch: true,
    extraHTTPHeaders: { "x-forwarded-for": `10.88.${clientN++}.1` },
  });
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
  const page = await ctx.newPage();
  page.on("console", (m) => {
    if (/\[me\]|\[join\]/.test(m.text())) engineLog += `\n[page] ${m.text()}`;
  });
  return { ctx, page };
}

async function enterCode(page: Page, code: string) {
  await page.getByTestId("car-mine").click();
  await page.getByTestId("me-code-input").fill(code.toLowerCase());
  await page.getByTestId("me-code-go").click();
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
  console.info(`[old hub] the page says: ${await page.getByTestId("me-code-error").textContent()}`);
  await ctx.close();
});

test("Play my PS5 from the car: code, playing as the host, Full screen and back, remembered, then straight in", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  await live(true);
  const { ctx, page } = await car(browser);
  const code = await newCode();
  expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);

  // /car → Play my PS5; Full screen there goes out through YouTube and back to the code step;
  // nothing secret in the trip's address.
  await page.goto(`${siteOrigin}/car`);
  await expect(page.getByTestId("car-home")).toBeVisible({ timeout: 20_000 });
  await page.getByTestId("car-mine").click();
  await expect(page.getByTestId("me-code-input")).toBeVisible();
  await page.getByTestId("car-full").click();
  await expect.poll(() => trips.length).toBe(1);
  expect(trips[0]).not.toContain("%23");
  expect(decodeURIComponent(trips[0])).toMatch(/\/join\/\?go=car&resume=tesla$/);
  await expect(page.getByTestId("me-code-input")).toBeVisible({ timeout: 20_000 });
  expect(page.url()).not.toContain("resume=tesla");
  expect(new URL(page.url()).hash).toBe("#step=me");
  // Back full screen: no second trip offered.
  await expect(page.getByTestId("car-full")).toHaveCount(0);

  // The code → playing as the host (no ask).
  await page.getByTestId("me-code-input").fill(code.toLowerCase());
  await page.getByTestId("me-code-go").click();
  await expect(page.getByTestId("me-remember")).toBeVisible({ timeout: 45_000 });
  await expect(page.getByTestId("join-owner")).toBeVisible();
  await expect.poll(async () => (await selfView()).active?.connected, { timeout: 10_000 }).toBe(true);
  expect((await selfView()).active?.name).toBe("Tesla");
  // The code was single use: the host's card no longer shows it.
  await expect.poll(async () => (await selfView()).code, { timeout: 10_000 }).toBeNull();
  await page.getByTestId("me-remember-no").click();
  await expect(page.getByTestId("me-remember")).toHaveCount(0);

  // A reload while playing (what the trip does mid-game) comes back to the same place: the
  // code was used, the resume token keeps the seat.
  await page.reload();
  await expect(page.getByTestId("join-owner")).toBeVisible({ timeout: 45_000 });
  await expect(page.getByTestId("me-code-input")).toHaveCount(0);

  // Leave: the place is given up, and /car asks for a code again.
  await page.mouse.move(900, 600);
  await page.mouse.move(940, 640);
  await page.getByTestId("join-leave").click();
  await expect.poll(async () => (await selfView()).active, { timeout: 15_000 }).toBeNull();

  // A second code, and this time Remember: the engine keeps the device, this browser its secret.
  const code2 = await newCode();
  await page.goto(`${siteOrigin}/car`);
  await enterCode(page, code2);
  await expect(page.getByTestId("me-remember")).toBeVisible({
    timeout: 45_000,
  });
  await page.getByTestId("me-remember-yes").click();
  await expect
    .poll(
      () => page.evaluate(() => localStorage.getItem("ps5upload.self.v1")),
      { timeout: 15_000 },
    )
    .not.toBeNull();
  await expect(page.getByTestId("me-remember")).toHaveCount(0);
  await expect
    .poll(async () => (await selfView()).devices.map((d) => d.name))
    .toEqual(["Tesla"]);
  const kept = JSON.parse(
    (await page.evaluate(() => localStorage.getItem("ps5upload.self.v1")))!,
  ) as { secret: string; device: string };
  // The engine never hands the secret back.
  expect(JSON.stringify(await selfView())).not.toContain(kept.secret);

  // /car again: Play my PS5 says where it goes, and goes straight in.
  await page.goto(`${siteOrigin}/car`);
  await expect(page.getByTestId("car-mine-sub")).not.toHaveText(
    /Your own PS5/,
    { timeout: 20_000 },
  );
  await page.getByTestId("car-mine").click();
  await expect(page.getByTestId("join-owner")).toBeVisible({ timeout: 45_000 });
  await expect(page.getByTestId("me-code-input")).toHaveCount(0);
  await expect(page.getByTestId("me-remember")).toHaveCount(0);

  // The host ends it: the car is out, the device stays remembered.
  await api("/api/join/self/end", { addr: consoleAddr });
  await expect
    .poll(async () => (await selfView()).active, { timeout: 10_000 })
    .toBeNull();
  expect((await selfView()).devices).toHaveLength(1);
  await ctx.close();
});

test("a forgotten device goes back to the code, said plainly", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const { ctx, page } = await car(browser);
  // Remember this context first (a code, then Remember).
  await page.goto(`${siteOrigin}/car`);
  await enterCode(page, await newCode());
  await page.getByTestId("me-remember-yes").click({ timeout: 45_000 });
  await expect
    .poll(
      () => page.evaluate(() => localStorage.getItem("ps5upload.self.v1")),
      { timeout: 15_000 },
    )
    .not.toBeNull();
  const kept = JSON.parse(
    (await page.evaluate(() => localStorage.getItem("ps5upload.self.v1")))!,
  ) as { device: string };
  await api("/api/join/self/forget", { id: kept.device });
  await page.goto(`${siteOrigin}/car`);
  await page.getByTestId("car-mine").click();
  await expect(page.getByTestId("me-code-error")).toContainText(
    "no longer remembers this device",
    { timeout: 45_000 },
  );
  expect(
    await page.evaluate(() => localStorage.getItem("ps5upload.self.v1")),
  ).toBeNull();
  // A wrong code: how many tries are left.
  await page.getByTestId("me-code-input").fill("00000-00000");
  await page.getByTestId("me-code-go").click();
  await expect(page.getByTestId("me-code-error")).toHaveText(
    /That code didn't work\. \d+ tr(y|ies) left\./,
    { timeout: 20_000 },
  );
  await ctx.close();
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
  await page.getByTestId("join-tesla-full").click();
  await expect.poll(() => trips.some((t) => t.includes("go%3Dcar"))).toBe(true);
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

for (const size of SIZES) {
  for (const lang of ["en", "de", "ar"] as const) {
    test(`live states at ${size.name}, ${lang}`, async ({ browser }) => {
      test.skip(!SHOTS, "screenshots only (PS5UPLOAD_SHOTS)");
      test.setTimeout(180_000);
      const tag = `${size.name}-${lang}`;
      const shot = (p: Page, n: string) =>
        p.screenshot({ path: `${SHOTS}/${n}-${tag}.png` });
      const { ctx, page } = await car(
        browser,
        { width: size.width, height: size.height },
        size.ua ?? "",
      );
      // The engine takes 10 connections a minute from one address, and all of these are this
      // computer's.
      await new Promise((r) => setTimeout(r, size.name === "car" ? 45_000 : 20_000));
      // Waiting: the host isn't playing yet.
      await live(false);
      await page.goto(`${siteOrigin}/me/?lang=${lang}`);
      await page
        .getByTestId("me-code-input")
        .fill((await newCode()).toLowerCase());
      await page.getByTestId("me-code-go").click();
      await expect(page.getByTestId("me-waiting")).toBeVisible({
        timeout: 45_000,
      });
      await shot(page, "me-waiting");
      await live(true);
      // The first time in: "Remember this device?".
      await expect(page.getByTestId("me-remember")).toBeVisible({
        timeout: 45_000,
      });
      await shot(page, "me-remember");
      await page.getByTestId("me-remember-yes").click();
      await expect(page.getByTestId("me-remember")).toHaveCount(0, {
        timeout: 15_000,
      });
      // A real picture on the stream, edge to edge, and the bar a pointer brings up.
      const stop = await picture(page);
      await expect
        .poll(
          () =>
            page.evaluate(() =>
              [...document.querySelectorAll("video")].some((v) => v.videoWidth > 0 && v.currentTime > 0),
            ),
          { timeout: 20_000 },
        )
        .toBe(true);
      if (size.name === "phone") await page.touchscreen.tap(195, 300);
      else {
        await page.mouse.move(700, 500);
        await page.mouse.move(760, 520);
      }
      await page.waitForTimeout(400);
      await shot(page, "me-playing");
      stop();
      // The remembered way in: /car, then straight to the game.
      await page.goto(`${siteOrigin}/car/?lang=${lang}`);
      await expect(page.getByTestId("car-home")).toBeVisible({
        timeout: 20_000,
      });
      await shot(page, "car-home-remembered-live");
      await page.getByTestId("car-mine").click();
      await expect(
        page
          .getByTestId("me-connecting")
          .or(page.getByTestId("join-owner"))
          .first(),
      ).toBeVisible({ timeout: 20_000 });
      await shot(page, "me-remembered-connecting");
      await expect(page.getByTestId("join-owner")).toBeVisible({
        timeout: 45_000,
      });
      await shot(page, "me-remembered-playing");
      await api("/api/join/self/end", { addr: consoleAddr });
      await ctx.close();
    });
  }
}
