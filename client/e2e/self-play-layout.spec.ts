import { createServer, type Server } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { routeEngine, seedConsole } from "./fixtures/engine";

// "Play from another device" and the car's pages (13.1.35), laid out on a car's screen, a computer
// and a phone, in English, German (long words) and Arabic (right to left): nothing wider than the
// screen, no overlaps, car buttons at least 64 px, the Play Room's steps side by side as in 13.1.33.
// The engine and the hub are faked here; self-play-car.spec.ts runs the real ones. With
// PS5UPLOAD_SHOTS=<dir> every state is saved as a PNG there to be looked at.

const SHOTS = process.env.PS5UPLOAD_SHOTS || "";
const SITE_DIR = fileURLToPath(new URL("../../site/", import.meta.url));
const TESLA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 Tesla/2026.26";
const SIZES = [
  { name: "car", width: 1920, height: 1200 },
  { name: "desktop", width: 1440, height: 900 },
  { name: "phone", width: 390, height: 844 },
] as const;
const LANGS = ["en", "de", "ar"] as const;

let site: Server;
let origin = "";

test.beforeAll(async () => {
  // The website as GitHub Pages serves it (a folder's index.html), and the hub its hub.json names.
  site = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    if (u.pathname === "/join/hub.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ hub: "hub.test" }));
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
      // GitHub Pages sends /me to /me/.
      if (existsSync(join(p, "index.html"))) {
        res.writeHead(301, { location: `${u.pathname}/` });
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
  origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
});

test.afterAll(async () => {
  await new Promise<void>((r) => (site ? site.close(() => r()) : r()));
});

async function shot(page: Page, name: string) {
  if (SHOTS)
    await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: false });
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

/** The hub as the page asks it: `/self/find` answered by `find`, the room codes none. */
async function fakeHub(
  page: Page,
  find: () => { status: number; body: unknown; delayMs?: number },
) {
  await page.route("https://hub.test/**", async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === "/self/find") {
      const f = find();
      if (f.delayMs) await new Promise((r) => setTimeout(r, f.delayMs));
      return route.fulfill({
        status: f.status,
        contentType: "application/json",
        body: JSON.stringify(f.body),
        headers: { "access-control-allow-origin": "*" },
      });
    }
    if (u.pathname === "/rooms/find")
      return route.fulfill({
        status: 404,
        contentType: "application/json",
        body: '{"why":"no_room"}',
        headers: { "access-control-allow-origin": "*" },
      });
    return route.fulfill({ status: 404, body: "" });
  });
  // A hub socket that takes the join and never answers the offer: "Connecting…" stays.
  await page.routeWebSocket(/hub\.test\/ws/, (ws) => {
    ws.onMessage((m) => {
      const v = JSON.parse(String(m)) as { t?: string };
      if (v.t === "join") ws.send(JSON.stringify({ t: "joined", gid: "g1" }));
    });
  });
}

const DEVICE = {
  v: 1,
  room: "AbCdEfGhIjKlMnOpQrStUh",
  hub: "hub.test",
  device: "dev_0123456789",
  secret: "c2VjcmV0LXNlY3JldC1zZWNyZXQtc2VjcmV0LXNlY3I",
  host: "Living room PC",
  saved: 1,
};

for (const size of SIZES) {
  for (const lang of LANGS) {
    test(`car pages at ${size.name} ${size.width}x${size.height}, ${lang}`, async ({
      browser,
    }) => {
      test.setTimeout(90_000);
      const ctx = await browser.newContext({
        viewport: { width: size.width, height: size.height },
        userAgent: size.name === "car" ? TESLA : undefined,
        hasTouch: size.name !== "desktop",
      });
      const page = await ctx.newPage();
      let findAnswer: { status: number; body: unknown; delayMs?: number } = {
        status: 404,
        body: { why: "no_code", tries_left: 4 },
      };
      await fakeHub(page, () => findAnswer);
      const tag = `${size.name}-${lang}`;

      // Home: two big choices, side by side on a wide screen, stacked on a phone.
      await page.goto(`${origin}/car/?lang=${lang}`);
      await expect(page.getByTestId("car-home")).toBeVisible({
        timeout: 20_000,
      });
      await expect(page).toHaveURL(/\/join\/\?go=car/);
      await assertLayout(page, ["car-mine", "car-room"]);
      await assertBigButtons(page);
      const [a, b] = [
        await page.getByTestId("car-mine").boundingBox(),
        await page.getByTestId("car-room").boundingBox(),
      ];
      if (size.width >= 640) expect(Math.abs(a!.y - b!.y)).toBeLessThan(2);
      else expect(b!.y).toBeGreaterThan(a!.y + a!.height);
      await shot(page, `car-home-${tag}`);

      // The controller help.
      await page.getByTestId("car-pad").click();
      await expect(page.getByTestId("car-pad-help")).toBeVisible();
      await assertLayout(page);
      await shot(page, `car-pad-help-${tag}`);
      await page.getByTestId("car-pad-help-ok").click();

      // Play my PS5 → the code: the field at the top, a wrong code says how many tries are left.
      await page.getByTestId("car-mine").click();
      const input = page.getByTestId("me-code-input");
      await expect(input).toBeVisible();
      await expect(input).toBeFocused();
      const box = await input.boundingBox();
      expect(box!.y + box!.height).toBeLessThan(size.height / 2 + 40);
      await assertLayout(page);
      await assertBigButtons(page);
      await shot(page, `me-code-empty-${tag}`);
      await input.fill("k7qxm 2pa9f");
      await expect(input).toHaveValue("K7QXM-2PA9F");
      // The whole code shows, large, in every language.
      const fit = await input.evaluate((el: HTMLInputElement) => ({
        over: el.scrollWidth - el.clientWidth,
        px: parseFloat(getComputedStyle(el).fontSize),
      }));
      expect(fit.over).toBeLessThanOrEqual(0);
      expect(fit.px).toBeGreaterThanOrEqual(size.name === "phone" ? 30 : 48);
      findAnswer = {
        status: 404,
        body: { why: "no_code", tries_left: 4 },
        delayMs: 1500,
      };
      await page.getByTestId("me-code-go").click();
      await expect(page.getByTestId("me-code-go")).toBeDisabled();
      await shot(page, `me-code-checking-${tag}`);
      await expect(page.getByTestId("me-code-error")).toBeVisible({
        timeout: 15_000,
      });
      if (lang === "en")
        await expect(page.getByTestId("me-code-error")).toHaveText(
          "That code didn't work. 4 tries left.",
        );
      await assertLayout(page);
      await shot(page, `me-code-error-${tag}`);

      // Back, then Join a room → its code.
      await page.getByTestId("me-code-back").click();
      await page.getByTestId("car-room").click();
      await page.getByTestId("car-room-code-input").fill("k7p2q9");
      await expect(page.getByTestId("car-room-code-input")).toHaveValue(
        "K7P-2Q9",
      );
      await page.getByTestId("car-room-code-go").click();
      await expect(page.getByTestId("car-room-code-error")).toBeVisible({
        timeout: 15_000,
      });
      await assertLayout(page);
      await assertBigButtons(page);
      await shot(page, `car-room-code-${tag}`);

      // Remembered: Play my PS5 says where it goes, and goes straight to connecting (no code).
      await page.evaluate(
        (d) => localStorage.setItem("ps5upload.self.v1", JSON.stringify(d)),
        DEVICE,
      );
      await page.goto(`${origin}/car/?lang=${lang}`);
      await expect(page.getByTestId("car-mine-sub")).toContainText(
        "Living room PC",
      );
      await assertLayout(page, ["car-mine", "car-room"]);
      await shot(page, `car-home-remembered-${tag}`);
      await page.getByTestId("car-mine").click();
      await expect(page.getByTestId("me-connecting")).toBeVisible();
      await expect(page.getByTestId("me-code-input")).toHaveCount(0);
      await assertLayout(page);
      await assertBigButtons(page);
      await shot(page, `me-connecting-${tag}`);
      await ctx.close();
    });
  }
}

test("keyboard and a TV remote move through the car's home and press with Enter", async ({
  page,
}) => {
  await fakeHub(page, () => ({
    status: 404,
    body: { why: "no_code", tries_left: 5 },
  }));
  await page.setViewportSize({ width: 1920, height: 1200 });
  await page.goto(`${origin}/car/`);
  await expect(page.getByTestId("car-mine")).toBeFocused({ timeout: 20_000 });
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("car-room")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("car-room-code-input")).toBeFocused();
});

test("/me opens on the code at its short address", async ({ page }) => {
  await fakeHub(page, () => ({
    status: 404,
    body: { why: "no_code", tries_left: 5 },
  }));
  await page.goto(`${origin}/me`);
  await expect(page).toHaveURL(/\/join\/\?go=me$/);
  await expect(page.getByTestId("me-code-input")).toBeVisible({
    timeout: 20_000,
  });
  // Its Home Screen entry starts at /car.
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute(
    "href",
    "../app-icon/car.webmanifest",
  );
  const m = (await (
    await page.request.get(`${origin}/app-icon/car.webmanifest`)
  ).json()) as {
    start_url: string;
    icons: Array<{ sizes: string; purpose?: string }>;
  };
  expect(m.start_url).toBe("../car/");
  expect(m.icons.map((i) => i.sizes)).toEqual(
    expect.arrayContaining(["192x192", "512x512"]),
  );
  expect(m.icons.some((i) => i.purpose === "maskable")).toBe(true);
});

// ── The host's side ───────────────────────────────────────────────────────────────────────────

type HostState = "none" | "code" | "playing";

function selfView(s: HostState) {
  const now = Math.floor(Date.now() / 1000);
  return {
    page: "ps5upload.phantomptr.com/me",
    page_url: "https://ps5upload.phantomptr.com/me/",
    ready: true,
    why: null,
    code:
      s === "none"
        ? null
        : {
            code: "K7QXM2PA9F",
            display: "K7QXM-2PA9F",
            expires_in_s: 581,
            console: "192.168.1.100",
          },
    active:
      s === "playing"
        ? {
            name: "Tesla",
            device: "d1",
            since_s: 40,
            connected: true,
            console: "192.168.1.100",
          }
        : null,
    devices:
      s === "none"
        ? []
        : [
            {
              id: "d1",
              name: "Tesla",
              added_unix: now - 86400,
              last_used_unix: now - 120,
              console: "192.168.1.100",
            },
            {
              id: "d2",
              name: "Windows PC with a much longer name than usual",
              added_unix: now - 86400 * 3,
              last_used_unix: now - 86400 * 2,
              console: "192.168.1.100",
            },
          ],
    host: "Ann",
  };
}

async function fakeHostEngine(page: Page, state: () => HostState) {
  await routeEngine(page, (path) => {
    if (path === "/api/version") return { version: "13.1.35", caps: {} };
    if (path === "/api/ps5/rp/session") return { host: null };
    if (path.startsWith("/api/join/self")) return selfView(state());
    return {};
  });
}

for (const size of [
  { name: "desktop", width: 1440, height: 900 },
  { name: "wide", width: 2560, height: 1300 },
  { name: "phone", width: 390, height: 844 },
  { name: "narrow", width: 360, height: 760 },
] as const) {
  for (const lang of LANGS) {
    test(`the host's card at ${size.name} ${size.width}x${size.height}, ${lang}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: size.width, height: size.height });
      await page.addInitScript(
        (l) => window.localStorage.setItem("ps5upload.lang", l),
        lang,
      );
      await seedConsole(page);
      let state: HostState = "none";
      await fakeHostEngine(page, () => state);
      await page.goto("/play", { waitUntil: "domcontentloaded" });
      const card = page.getByTestId("pfd");
      await expect(card).toBeVisible({ timeout: 30_000 });
      await card.scrollIntoViewIfNeeded();
      await assertLayout(page);
      await card.screenshot({
        path: SHOTS
          ? `${SHOTS}/host-card-empty-${size.name}-${lang}.png`
          : undefined,
      });
      // The warning, before the first code.
      await page.getByTestId("pfd-start").click();
      await expect(page.getByTestId("pfd-warning")).toBeVisible();
      await assertLayout(page);
      if (SHOTS)
        await card.screenshot({
          path: `${SHOTS}/host-card-warning-${size.name}-${lang}.png`,
        });
      state = "code";
      await page.getByTestId("pfd-make").click();
      await expect(page.getByTestId("pfd-code")).toHaveText("K7QXM-2PA9F");
      await expect(page.getByTestId("pfd-devices")).toBeVisible();
      await assertLayout(page);
      // The code never runs off its card.
      // The address on one line (never broken mid-word).
      expect(
        (await page.getByTestId("pfd-page").boundingBox())!.height,
      ).toBeLessThan(36);
      // Right to left, the address starts at the right like the rest of the card.
      if (lang === "ar") {
        const p = (await page.getByTestId("pfd-page").boundingBox())!;
        const t = (await page.getByTestId("pfd-page").locator("bdi").boundingBox())!;
        expect(Math.abs(p.x + p.width - (t.x + t.width))).toBeLessThan(2);
      }
      const [c, k] = [
        await card.boundingBox(),
        await page.getByTestId("pfd-code").boundingBox(),
      ];
      expect(k!.x + k!.width).toBeLessThanOrEqual(c!.x + c!.width + 1);
      if (SHOTS)
        await card.screenshot({
          path: `${SHOTS}/host-card-code-${size.name}-${lang}.png`,
        });
      state = "playing";
      await expect(page.getByTestId("pfd-active")).toBeVisible({
        timeout: 5000,
      });
      await assertLayout(page);
      if (SHOTS)
        await card.screenshot({
          path: `${SHOTS}/host-card-playing-${size.name}-${lang}.png`,
        });
    });
  }
}

// ── The Play Room panel: as in 13.1.33 (its steps side by side on a computer) ────────────────────

const KEY = "00112233445566778899aabbccddeeff";
const ROOM_LINK = `http://192.168.1.9:19113/join#i=${KEY}&n=Ann`;

async function fakeRoomEngine(page: Page) {
  await routeEngine(page, (path) => {
    if (path === "/api/version") return { version: "13.1.35", caps: {} };
    if (path === "/api/ps5/rp/session") return { host: null };
    if (path.startsWith("/api/join/self")) return selfView("none");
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
