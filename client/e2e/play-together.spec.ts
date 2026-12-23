import { readFile } from "node:fs/promises";
import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { routeEngine, toRoomForm } from "./fixtures/engine";

// Play Together (#641): friends play the host's PS5 as Player 2–4. The host opens it from the
// stream bar (QR, Allow, Remove); a friend's browser opens /join (the engine's join_page.html,
// npm run build:join) and plays through /api/join/ws; the app joins from Play › Join a friend
// through its own engine (/api/join/relay). A fake engine on every side; everything muted
// (playwright.config.ts --mute-audio).

const INVITE = "00112233445566778899aabbccddeeff";
const LINK = `http://192.168.1.9:19113/join#i=${INVITE}&n=Ann`;

async function consoleSetUp(page: Page) {
  await page.addInitScript(() => {
    window.localStorage.setItem("ps5upload.host", "192.168.1.100");
    window.localStorage.setItem(
      "ps5upload.roster.v1",
      JSON.stringify({
        active_id: "p1",
        profiles: [
          {
            id: "p1",
            name: "Living room",
            host: "192.168.1.100",
            wake_regist_key: "00112233",
            wake_rp_key: "00000000000000000000000000000001",
          },
        ],
      }),
    );
  });
}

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

test("the host invites, allows a friend, sees their delay and removes them", async ({ page }) => {
  await consoleSetUp(page);
  const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
  let phase: "open" | "asked" | "playing" | "kicked" = "open";
  let padRefused = false;
  await routeEngine(page, (path, req) => {
    let body: unknown = {};
    if (path === "/api/version") body = { version: "10.8.0", caps: {} };
    if (path === "/api/ps5/rp/session") body = { host: null };
    if (path.startsWith("/api/join")) {
      if (req.method() === "POST") {
        const b = req.postDataJSON() as Record<string, unknown>;
        posts.push({ path, body: b });
        if (path === "/api/join/decide") phase = "playing";
        if (path === "/api/join/kick") phase = "kicked";
      }
      // What the engine answers (join.rs): GET, open and close the whole state; invite the
      // invite; decide and kick {ok}; settings {settings}.
      const invite = {
        key: INVITE,
        code: "K7M2QX",
        code_display: "K7M-2QX",
        url: LINK,
        urls: [LINK, `http://100.64.0.7:19113/join#i=${INVITE}&n=Ann`],
        expires_in_s: 1800,
      };
      const guest = (state: string) => ({
        id: 4, name: "Ben", player: 2, state, connected: state !== "left", reconnect_left_s: null,
        rtt_ms: state === "left" ? null : 180, queue: 0, skipped: 0, since_s: 5, why: state === "left" ? "kicked" : null,
        pad_refused: padRefused,
      });
      const whole = {
        open: true,
        console: "192.168.1.100",
        playing: true,
        host_away_s: null,
        invite,
        players_in: phase === "playing" ? 1 : 0,
        guests: phase === "playing" ? [guest("playing")] : phase === "kicked" ? [guest("left")] : [],
        pending: phase === "asked" ? [{ id: 4, name: "Ben", state: "asking" }] : [],
        settings: { block_system_buttons: true, max_players: 3 },
        max_guests: 3,
        ws: "ws://192.168.1.50:19113/api/join/ws",
      };
      body =
        path === "/api/join/invite"
          ? invite
          : path === "/api/join/decide" || path === "/api/join/kick"
            ? { ok: true }
            : path === "/api/join/settings"
              ? { settings: whole.settings }
              : whole;
    }
    return body;
  });
  await page.routeWebSocket(/\/api\/ps5\/rp\/ws/, (ws) => {
    ws.onMessage((m) => {
      if ((JSON.parse(String(m)) as { host?: string }).host) ws.send(JSON.stringify({ stage: "first_frame" }));
    });
  });

  await page.goto("/play", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Play", exact: true })).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("rp-start").click();
  await page.getByTestId("rp-toolbar").hover();
  await page.getByTestId("rp-together").click();
  // The stream bar's button switches to Play › Play together.
  await expect(page.getByRole("radio", { name: "Rooms" })).toHaveAttribute("aria-checked", "true");

  // ① Invite: the QR code, the link and the other address.
  const panel = page.getByTestId("pt-panel");
  await expect(panel.getByTestId("pt-qr")).toBeVisible();
  await expect(panel.getByTestId("pt-url")).toHaveText(LINK);
  await expect.poll(() => posts.map((p) => p.path)).toContain("/api/join/open");
  expect(posts.find((p) => p.path === "/api/join/open")?.body).toEqual({ addr: "192.168.1.100" });
  await panel.getByTestId("pt-address").nth(1).click();
  await expect(panel.getByTestId("pt-url")).toHaveText(`http://100.64.0.7:19113/join#i=${INVITE}&n=Ann`);
  await expect(panel.getByTestId("pt-code")).toHaveText("K7M-2QX");
  await expect(panel.getByTestId("pt-tailscale")).toContainText("Tailscale");
  await expect(panel.getByTestId("pt-player-2")).toContainText("Free");

  // ② A friend asks: Allow over the picture.
  phase = "asked";
  await expect(page.getByTestId("pt-ask")).toContainText("Ben wants to play with you", { timeout: 10_000 });
  await page.getByTestId("pt-allow").click();
  await expect.poll(() => posts.find((p) => p.path === "/api/join/decide")?.body).toEqual({ addr: "192.168.1.100", id: 4, allow: true });

  // Playing: name, status, a slow delay in red, and the advice.
  const card = panel.getByTestId("pt-player-2");
  await expect(card.getByTestId("pt-player-name")).toHaveText("Ben", { timeout: 10_000 });
  await expect(card.getByTestId("pt-player-status")).toHaveText("Playing");
  await expect(card.getByTestId("pt-player-delay")).toHaveAttribute("data-tone", "slow");
  await expect(panel.getByTestId("pt-slow")).toContainText("Ben's connection is slow (180 ms)");
  // …with the fix in it, not a setting to go and find.
  await expect(panel.getByTestId("pt-slow-720")).toHaveText("Switch to 720p");

  // Stopping Play with a friend in asks first; No keeps playing.
  await page.getByTestId("rp-toolbar").hover();
  await page.getByTestId("rp-toolbar").getByTestId("rp-stop").click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("Stopping Play ends the Play Room for 1 friend(s). Continue?");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByTestId("rp-toolbar")).toBeAttached();

  // Block PS & Create is a setting the engine keeps.
  await panel.getByTestId("pt-block").getByRole("switch").click();
  await expect.poll(() => posts.find((p) => p.path === "/api/join/settings")?.body).toEqual({
    addr: "192.168.1.100",
    block_system_buttons: false,
  });

  await expect(card.getByTestId("pt-player-pad-refused")).toHaveCount(0);
  // The PS5 keeps refusing Ben's controller (#1079): said on his card, until it takes it again.
  padRefused = true;
  await expect(card.getByTestId("pt-player-pad-refused")).toHaveText(
    "Your PS5 isn't taking Ben's controller: their presses don't reach the TV. Older PS5 firmware may not support extra controllers.",
    { timeout: 10_000 },
  );
  padRefused = false;
  await expect(card.getByTestId("pt-player-pad-refused")).toHaveCount(0, { timeout: 10_000 });

  // Remove is in the player's menu (Play Rooms), with a choice whether to let them back.
  await card.getByRole("button", { name: "Ben: more" }).click();
  await page.getByTestId("room-player-remove").click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove", exact: true }).click();
  await expect.poll(() => posts.find((p) => p.path === "/api/join/kick")?.body).toEqual({ addr: "192.168.1.100", player: 2 });
  await expect(card.getByTestId("pt-player-status")).toHaveText("Left", { timeout: 10_000 });

  // On a phone the long "Use a phone as your controller, or let someone watch" wraps inside the
  // panel (it ran past the right edge, cut off).
  const wide = page.viewportSize();
  await page.setViewportSize({ width: 360, height: 800 });
  const phones = await panel.getByTestId("pt-phones").boundingBox();
  const panelBox = await panel.boundingBox();
  expect((phones?.x ?? 0) + (phones?.width ?? 0)).toBeLessThanOrEqual((panelBox?.x ?? 0) + (panelBox?.width ?? 0));
  expect((phones?.x ?? 0) + (phones?.width ?? 0)).toBeLessThanOrEqual(360);
  if (wide) await page.setViewportSize(wide);

  // The phones panel is one click away.
  await panel.getByTestId("pt-phones").click();
  await expect(page.getByTestId("rp-phone-pads")).toBeVisible();
});

test("Play together and Play my PS5 are one stream: switching pages never restarts or stops it", async ({ page }) => {
  await consoleSetUp(page);
  const posts: string[] = [];
  await routeEngine(page, (path, req) => {
    if (path === "/api/version") return { version: "10.8.0", caps: {} };
    if (path === "/api/ps5/rp/session") return { host: null };
    if (!path.startsWith("/api/join")) return {};
    if (req.method() === "POST") posts.push(path);
    const invite = { key: INVITE, code: "K7M2QX", code_display: "K7M-2QX", url: LINK, urls: [LINK], expires_in_s: 1800 };
    if (path === "/api/join/invite") return invite;
    return {
      open: posts.includes("/api/join/open") && !posts.includes("/api/join/close"),
      console: "192.168.1.100",
      playing: true,
      invite,
      players_in: 0,
      guests: [],
      pending: [],
      settings: { block_system_buttons: true, max_players: 3 },
      max_guests: 3,
    };
  });
  let streams = 0;
  await page.routeWebSocket(/\/api\/ps5\/rp\/ws/, (ws) => {
    streams += 1;
    ws.onMessage((m) => {
      if ((JSON.parse(String(m)) as { host?: string }).host) ws.send(JSON.stringify({ stage: "first_frame" }));
    });
  });

  await page.goto("/play", { waitUntil: "domcontentloaded" });
  // Before a stream: Play together explains itself and has one button.
  await page.getByRole("radio", { name: "Rooms" }).click({ timeout: 30_000 });
  await expect(page.getByTestId("pt-start")).toContainText("Play your PS5 games with friends");
  await expect(page.getByTestId("rp-start")).toHaveCount(0);
  await toRoomForm(page);
  await page.getByTestId("pt-start-invite").click();

  // Start and invite: the stream, then Play Together opened with its invite.
  const panel = page.getByTestId("pt-panel");
  await expect(panel.getByTestId("pt-url")).toHaveText(LINK, { timeout: 15_000 });
  await expect.poll(() => posts).toContain("/api/join/open");
  await expect(page.getByTestId("rp-stage")).toBeVisible();
  expect(streams).toBe(1);

  // To Play my PS5 and back: the same stream all along, never stopped.
  await page.getByRole("radio", { name: "Play here" }).click();
  await expect(panel).toHaveCount(0);
  await expect(page.getByTestId("rp-stop").first()).toBeAttached();
  await page.getByRole("radio", { name: "Rooms" }).click();
  await expect(panel.getByTestId("pt-url")).toHaveText(LINK);
  await page.getByRole("radio", { name: "Rooms" }).click();
  await page.getByRole("radio", { name: "Join with a code/link" }).click();
  await page.getByRole("radio", { name: "Rooms" }).click();
  await expect(panel.getByTestId("pt-url")).toHaveText(LINK);
  await expect(page.getByTestId("rp-stop").first()).toBeAttached();
  expect(streams).toBe(1);
  expect(posts).not.toContain("/api/join/close");

  // Close Play Together: back to Play my PS5, still streaming.
  await panel.getByTestId("pt-close").click();
  // Close room asks first (it names who leaves; nobody here).
  await page.getByRole("alertdialog").getByRole("button", { name: "Close room" }).click();
  await expect.poll(() => posts).toContain("/api/join/close");
  await expect(page.getByRole("radio", { name: "Play here" })).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("rp-stop").first()).toBeAttached();
  expect(streams).toBe(1);
});

// Looking at a tab must not publish anything: it opened the last room at once, a Public one too.
for (const vis of ["private", "public"] as const)
  test(`Your room while playing shows what would open, and opens nothing until asked (last room ${vis})`, async ({ page }) => {
    await consoleSetUp(page);
    const posts: { path: string; body: unknown }[] = [];
    await routeEngine(page, (path, req) => {
      if (path === "/api/version") return { version: "14.0.0", caps: {} };
      if (path === "/api/ps5/rp/session") return { host: null };
      if (!path.startsWith("/api/join")) return {};
      if (req.method() === "POST") posts.push({ path, body: req.postDataJSON() });
      const open = posts.some((p) => p.path === "/api/join/open");
      const invite = { key: INVITE, code: "K7M2QX", code_display: "K7M-2QX", url: LINK, urls: [LINK], expires_in_s: 1800 };
      if (path === "/api/join/invite") return invite;
      return {
        open,
        console: "192.168.1.100",
        playing: true,
        invite: open ? invite : null,
        guests: [],
        pending: [],
        settings: { block_system_buttons: true, max_players: 3, invites: "anywhere", internet_invites: true },
        room_saved: { visibility: vis, size: 4, name: "Couch", name_default: "Ann's room", player_default: "Ann", public_ok: true },
      };
    });
    await page.routeWebSocket(/\/api\/ps5\/rp\/ws/, (ws) => {
      ws.onMessage((m) => {
        if ((JSON.parse(String(m)) as { host?: string }).host) ws.send(JSON.stringify({ stage: "first_frame" }));
      });
    });
    const opens = () => posts.filter((p) => p.path === "/api/join/open");
    await page.goto("/play", { waitUntil: "domcontentloaded" });
    await page.getByTestId("rp-start").click({ timeout: 30_000 });
    await expect(page.getByTestId("rp-stop").first()).toBeAttached();
    await page.getByRole("radio", { name: "Rooms" }).click();
    const card = page.getByTestId("room-setup");
    await expect(card.getByTestId("room-setup-name")).toHaveText("Couch");
    await expect(card.getByTestId("room-setup-summary")).toHaveText(`4 players · ${vis === "public" ? "Public" : "Private"}`);
    await expect(card.getByTestId("room-setup-public")).toHaveCount(vis === "public" ? 1 : 0);
    await page.waitForTimeout(1500);
    expect(opens()).toEqual([]);

    // The stream bar's Play Room button asks for a room: the last one opens in that press, unless
    // it was Public, which is shown first.
    await page.getByRole("radio", { name: "Play here" }).click();
    await page.getByTestId("rp-toolbar").hover();
    await page.getByTestId("rp-together").click();
    if (vis === "public") {
      await expect(page.getByTestId("room-setup-public")).toHaveText("Anyone can find it in Rooms");
      expect(opens()).toEqual([]);
      await page.getByTestId("pt-start-invite").click();
    }
    await expect(page.getByTestId("pt-panel")).toBeVisible();
    await expect.poll(() => opens().length).toBeGreaterThan(0);
  });

test("Play together with a console not set up says so, and its button is Set up Play", async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem("ps5upload.host", "192.168.1.100");
    window.localStorage.setItem(
      "ps5upload.roster.v1",
      JSON.stringify({ active_id: "p1", profiles: [{ id: "p1", name: "Living room", host: "192.168.1.100" }] }),
    );
  });
  await routeEngine(page, (path) => (path === "/api/version" ? { version: "10.8.0", caps: {} } : path === "/api/ps5/rp/session" ? { host: null } : {}));
  await page.goto("/play", { waitUntil: "domcontentloaded" });
  await page.getByRole("radio", { name: "Rooms" }).click({ timeout: 30_000 });
  await toRoomForm(page);
  await expect(page.getByTestId("pt-start-invite")).toHaveCount(0);
  await page.getByTestId("play-open-setup").click();
  await expect(page).toHaveURL(/\/play\/setup$/);
});

test("an old helper is pointed at the update", async ({ page }) => {
  await consoleSetUp(page);
  await page.route(
    (url) => url.pathname.startsWith("/api/"),
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      let body: unknown = {};
      if (path === "/api/version") body = { version: "10.8.0", caps: {} };
      if (path === "/api/ps5/rp/session") body = { host: null };
      // The engine refuses to open with 409 {"error":"old_helper"}; the state stays closed.
      if (path === "/api/join/open") {
        await route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "old_helper" }) });
        return;
      }
      if (path.startsWith("/api/join")) body = { open: false };
      await route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
    },
  );
  await page.routeWebSocket(/\/api\/ps5\/rp\/ws/, (ws) => {
    ws.onMessage((m) => {
      if ((JSON.parse(String(m)) as { host?: string }).host) ws.send(JSON.stringify({ stage: "first_frame" }));
    });
  });
  await page.goto("/play", { waitUntil: "domcontentloaded" });
  await page.getByTestId("rp-start").click({ timeout: 30_000 });
  await page.getByTestId("rp-toolbar").hover();
  await page.getByTestId("rp-together").click();
  await expect(page.getByTestId("pt-helper-old")).toContainText("Update the helper to play together");
  await expect(page.getByTestId("pt-qr")).toHaveCount(0);
});

/** The guest page as the engine serves it. Unless `ask`, this browser already chose to stay in
 *  the browser (remembered on "How do you want to play?", JoinChooser). */
async function serveJoinPage(page: Page, { ask = false }: { ask?: boolean } = {}) {
  const html = await readFile(new URL("../../engine/crates/ps5upload-engine/src/join_page.html", import.meta.url), "utf8");
  await page.route("**/join", (route) => route.fulfill({ contentType: "text/html", body: html }));
  // Its other languages, beside it as the engine serves them (join_lang.rs).
  await page.route("**/join/lang/*.json", async (route) => {
    const name = new URL(route.request().url()).pathname.split("/").pop()!;
    const body = await readFile(new URL(`../../engine/crates/ps5upload-engine/src/join_lang/${name}`, import.meta.url), "utf8").catch(() => null);
    return body === null ? route.fulfill({ status: 404, body: "" }) : route.fulfill({ contentType: "application/json", body });
  });
  if (!ask) await page.addInitScript(() => localStorage.setItem("ps5upload.openIn", "browser"));
}

test("a friend's browser asks first: the PS5Upload app, this browser, or their own PS5 / PS4", async ({ page }) => {
  await serveJoinPage(page, { ask: true });
  await page.goto(`/join#i=${INVITE}&n=Ann`, { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("join-chooser")).toContainText("How do you want to play?");
  await expect(page.getByTestId("open-in-app")).toHaveText("Open in the PS5Upload app");
  await expect(page.getByTestId("choose-download")).toHaveAttribute("href", "https://ps5upload.phantomptr.com/#download");
  await expect(page.getByTestId("choose-ps5")).toHaveText("Play on my PS5 / PS4");
  // An invite says nothing about viewers: no Watch.
  await expect(page.getByTestId("choose-watch")).toHaveCount(0);
  await expect(page.getByTestId("join-name-step")).toHaveCount(0);
  await page.getByTestId("open-in-remember").check();
  await page.getByTestId("open-in-browser").click();
  await expect(page.getByTestId("join-name-step")).toBeVisible();
  // Remembered: the next link goes straight to the page.
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("join-name-step")).toBeVisible();
  await expect(page.getByTestId("join-chooser")).toHaveCount(0);
});

test("a browser that carried on without remembering isn't asked again on a reload", async ({ page }) => {
  await serveJoinPage(page, { ask: true });
  await page.goto(`/join#i=${INVITE}&n=Ann`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("open-in-browser").click();
  await expect(page.getByTestId("join-name-step")).toBeVisible();
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("join-name-step")).toBeVisible();
  await expect(page.getByTestId("join-chooser")).toHaveCount(0);
});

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

test("a friend's browser joins, plays as Player 2, and survives a dropped connection", async ({ page }) => {
  await fakeController(page);
  await serveJoinPage(page);
  const hellos: Array<Record<string, unknown>> = [];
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
      if (v.ping !== undefined) ws.send(JSON.stringify({ pong: v.ping }));
      if (!v.hello) return;
      hellos.push(v.hello);
      const joined = () => {
        ws.send(JSON.stringify({ stage: "joined", player: 2, token: "TOKEN-1", hevc: false }));
        ws.send(JSON.stringify({ status: { player: 2, state: "picking_user", rtt_ms: 12, host: "Ann", block_system: true } }));
        for (const f of stream) ws.send(Buffer.from(f));
      };
      // A resume is answered a moment later, so the Reconnecting overlay shows meanwhile.
      if (v.hello.resume === "TOKEN-1") setTimeout(joined, 1500);
      else {
        ws.send(JSON.stringify({ stage: "asking" }));
        allow = joined;
      }
    });
  });

  await page.goto("/", { waitUntil: "domcontentloaded" });
  stream = await makeStream(page);
  await page.goto(`/join#i=${INVITE}&n=Ann`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("join-name").fill("Ben");
  await page.getByTestId("join-go").click();
  await expect(page.getByTestId("join-stage")).toHaveText("Waiting for Ann to let you in", { timeout: 30_000 });
  // 13.0 adds the device id, the room protocol and what this build can do.
  expect(hellos[0]).toMatchObject({ name: "Ben", invite: INVITE, proto: 2 });

  allow();
  await expect(page.getByTestId("join-player")).toHaveText("You are Player 2");
  await expect(page.getByTestId("join-picking")).toHaveText("Press PS and choose Add User › Play quickly.");
  await expect(page.getByTestId("join-guide")).toContainText("On your controller, press PS once");
  await expect(page.getByTestId("join-pad")).toHaveText("Your controller is ready");
  await expect.poll(() => page.getByTestId("watch-canvas").evaluate((c) => (c as HTMLCanvasElement).width)).toBe(320);
  await expect(page.getByTestId("join-delay")).toBeVisible({ timeout: 5_000 });

  // Cross held: the exact frame, then keepalives at least every 100 ms.
  await press(page, 0, 1);
  await expect.poll(() => frames.some((f) => f[5] === 1)).toBe(true);
  const f = frames.find((x) => x[5] === 1)!;
  expect(f[0]).toBe(0x01);
  expect(f.slice(5)).toEqual([1, 0, 0, 0, 128, 128, 128, 128, 0, 0, 0]);
  const n = frames.length;
  await expect.poll(() => frames.length - n, { timeout: 1_500 }).toBeGreaterThanOrEqual(4);
  const seqs = frames.map((x) => new DataView(Uint8Array.from(x).buffer).getUint32(1, true));
  for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBeGreaterThan(seqs[i - 1]);
  await press(page, 0, 0);

  // The network drops: Reconnecting, then back in as Player 2 with the token, no new ask.
  await sockets[0].close();
  await expect(page.getByTestId("join-reconnecting")).toBeVisible();
  await expect(page.getByTestId("join-reconnecting-left")).toContainText("Your place is kept for 0:");
  await expect(page.getByTestId("join-reconnecting")).toHaveCount(0, { timeout: 10_000 });
  expect(hellos[hellos.length - 1]).toMatchObject({ name: "Ben", invite: INVITE, resume: "TOKEN-1" });
  await expect(page.getByTestId("join-player")).toHaveText("You are Player 2");

  // Leave says so.
  const last = sockets[sockets.length - 1];
  const left = new Promise<void>((resolve) =>
    last.onMessage((m) => {
      if (typeof m === "string" && m.includes('"leave"')) resolve();
    }),
  );
  await page.getByTestId("join-leave").click();
  await left;
  await expect(page.getByTestId("join-name-step")).toBeVisible();
});

test.describe("a friend's phone", () => {
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true });

  test("plays with the on-screen controller", async ({ page }) => {
    await serveJoinPage(page);
    const frames: number[][] = [];
    let say: (m: object) => void = () => {};
    await page.routeWebSocket(/\/api\/join\/ws/, (ws) => {
      say = (m) => ws.send(JSON.stringify(m));
      ws.onMessage((m) => {
        if (typeof m !== "string") return void frames.push([...m]);
        const ping = (JSON.parse(m) as { ping?: number }).ping;
        if (ping !== undefined) ws.send(JSON.stringify({ pong: ping }));
        if (m.includes("hello")) ws.send(JSON.stringify({ stage: "joined", player: 3, token: "T3", hevc: false }));
      });
    });
    await page.goto(`/join#i=${INVITE}`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("join-name").fill("Cy");
    await page.getByTestId("join-go").tap();
    await expect(page.getByTestId("join-player")).toHaveText("You are Player 3", { timeout: 30_000 });
    await page.getByTestId("join-guide-ok").tap();
    await expect(page.getByTestId("join-hold-hint")).toBeVisible();
    await page.getByRole("button", { name: "✕" }).tap();
    await expect.poll(() => frames.some((f) => f[5] === 1)).toBe(true);

    // On touch the buttons start hidden and never come back by themselves (a tap is the
    // game's); the controller's menu button brings them back, in the middle of the picture,
    // clear of the controller's buttons.
    const bar = page.getByTestId("join-bar");
    await expect(bar).toHaveAttribute("data-shown", "0", { timeout: 6_000 });
    await expect(page.getByTestId("join-delay-corner")).toBeVisible();
    await page.getByTestId("rp-menu-handle").tap();
    await expect(bar).toHaveAttribute("data-shown", "1");
    const card = (await bar.boundingBox())!;
    const parts = ["L1", "R1", "L2", "R2", "Touchpad", "PS", "Options", "Create", "↑", "↓", "←", "→", "△", "□", "○", "✕"];
    for (const name of parts) {
      const b = (await page.getByLabel(name, { exact: true }).first().boundingBox())!;
      const apart = card.x + card.width <= b.x || b.x + b.width <= card.x || card.y + card.height <= b.y || b.y + b.height <= card.y;
      expect(apart, `the buttons overlap ${name}`).toBe(true);
    }
    // They stay until hidden: Hide puts them away.
    await page.waitForTimeout(4_000);
    await expect(bar).toHaveAttribute("data-shown", "1");
    await page.getByTestId("join-hide-controls").tap();
    await expect(bar).toHaveAttribute("data-shown", "0");
    // The hold hint is a one-time thing: buttons shown within its 6 s don't keep it for good.
    await expect(page.getByTestId("join-hold-hint")).toHaveCount(0, { timeout: 4_000 });

    // A long press on the picture (away from the controller) shows them; a short tap doesn't.
    const stage = page.getByTestId("join-stage-view");
    const press = async (ms: number) => {
      const at = { pointerType: "touch", pointerId: 7, isPrimary: true, clientX: 422, clientY: 40, bubbles: true };
      await stage.dispatchEvent("pointerdown", at);
      await page.waitForTimeout(ms);
      await stage.dispatchEvent("pointerup", at);
    };
    await press(100);
    await expect(bar).toHaveAttribute("data-shown", "0");
    await press(700);
    await expect(bar).toHaveAttribute("data-shown", "1");
    await press(700);
    await expect(bar).toHaveAttribute("data-shown", "0");

    // The TV asks who's using the controller: the card stays away, because it would sit right on
    // the console's menu (#649). A note at the top says what to do, and leaves the middle clear.
    say({ status: { player: 3, state: "picking_user", rtt_ms: 12, host: "Ann", block_system: true } });
    const note = page.getByTestId("join-picking-note");
    await expect(note).toBeVisible();
    await expect(bar).toHaveAttribute("data-shown", "0");
    const box = await note.boundingBox();
    expect((box?.y ?? 999) + (box?.height ?? 0)).toBeLessThan(60);
    // Still there if asked for: then the card says it and the note goes.
    await press(700);
    await expect(bar).toHaveAttribute("data-shown", "1");
    await expect(page.getByTestId("join-picking")).toBeVisible();
    await expect(note).toBeHidden();
    await page.getByTestId("join-hide-controls").tap();
    await expect(bar).toHaveAttribute("data-shown", "0");
  });
});

test("a friend is told why they can't play, and can ask again", async ({ page }) => {
  await serveJoinPage(page);
  const answers = ["not_playing", "full", "denied", "key"];
  const texts: Record<string, string> = {
    not_playing: "Ann isn't playing right now. Ask Ann to start Play first.",
    full: "The game is full.",
    denied: "Ann didn't let you in this time.",
    key: "This invite has expired. Ask Ann for a new link.",
  };
  let asked = 0;
  await page.routeWebSocket(/\/api\/join\/ws/, (ws) => {
    ws.onMessage((m) => {
      if (typeof m === "string" && m.includes("hello")) ws.send(JSON.stringify({ stage: "refused", why: answers[asked++] }));
    });
  });
  await page.goto(`/join#i=${INVITE}&n=Ann`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("join-name").fill("Ben");
  await page.getByTestId("join-go").click();
  for (let i = 0; i < answers.length; i++) {
    await expect(page.getByTestId("join-ended")).toHaveAttribute("data-why", answers[i], { timeout: 30_000 });
    await expect(page.getByTestId("join-ended-text")).toHaveText(texts[answers[i]]);
    if (i === 0) await expect(page.getByTestId("join-again")).toHaveText("Try again");
    if (i + 1 < answers.length) await page.getByTestId("join-again").click();
  }
  // A link the room doesn't take any more: asking again with it can't work, so it isn't offered.
  await expect(page.getByTestId("join-again")).toHaveCount(0);
  await expect(page.getByTestId("join-done")).toBeVisible();
});

test.describe("a friend whose browser speaks German", () => {
  test.use({ locale: "de-DE" });

  test("gets the page in German", async ({ page }) => {
    await serveJoinPage(page);
    await page.goto(`/join#i=${INVITE}&n=Ann`, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: "Bei Freunden mitspielen" })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("join-go")).toHaveText("Mitspielen");
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
  });
});

test("the host stopping keeps the friend's place until they play again", async ({ page }) => {
  await serveJoinPage(page);
  let bye: () => void = () => {};
  let back: () => void = () => {};
  const hellos: Array<Record<string, unknown>> = [];
  await page.routeWebSocket(/\/api\/join\/ws/, (ws) => {
    ws.onMessage((m) => {
      if (typeof m !== "string" || !m.includes("hello")) return;
      const hello = (JSON.parse(m) as { hello: Record<string, unknown> }).hello;
      hellos.push(hello);
      if (hello.resume === "T") {
        // The host's engine holds a resume until they play again.
        ws.send(JSON.stringify({ stage: "waiting", why: "host_stopped" }));
        back = () => ws.send(JSON.stringify({ stage: "joined", player: 2, token: "T", hevc: false }));
        return;
      }
      ws.send(JSON.stringify({ stage: "joined", player: 2, token: "T", hevc: false }));
      bye = () => ws.send(JSON.stringify({ bye: "host_stopped" }));
    });
  });
  await page.goto(`/join#i=${INVITE}&n=Ann`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("join-name").fill("Ben");
  await page.getByTestId("join-go").click();
  await expect(page.getByTestId("join-player")).toBeVisible({ timeout: 30_000 });
  bye();
  await expect(page.getByTestId("join-host-away")).toHaveText("The host's stream stopped. Waiting for the host…");
  await expect(page.getByTestId("join-host-away-left")).toContainText(/Your place is kept for 0:[0-5]\d\./);
  await expect.poll(() => hellos.length).toBe(2);
  expect(hellos[1].resume).toBe("T");
  back();
  await expect(page.getByTestId("join-host-away")).toHaveCount(0);
  await expect(page.getByTestId("join-player")).toBeVisible();

  // Waiting is never a trap: Leave is on the waiting screen and ends it at once.
  bye();
  await expect(page.getByTestId("join-host-away")).toBeVisible();
  await page.getByTestId("join-reconnecting-leave").click();
  await expect(page.getByTestId("join-reconnecting")).toHaveCount(0);
  await expect(page.getByTestId("join-go")).toBeVisible();
});

test("while the PS5's picker may be up: one banner at the top, never the host's profile", async ({ page }) => {
  await serveJoinPage(page);
  let send: (status: Record<string, unknown>) => void = () => {};
  await page.routeWebSocket(/\/api\/join\/ws/, (ws) => {
    ws.onMessage((m) => {
      if (typeof m !== "string" || !m.includes("hello")) return;
      ws.send(JSON.stringify({ stage: "joined", player: 2, token: "T", hevc: false }));
      send = (status) => ws.send(JSON.stringify({ status: { player: 2, state: "picking_user", host: "Ann", pick: "picking", ...status } }));
      send({ picker: true, pick_guard: { on_host: false, blocked: false, host: "Ann" } });
    });
  });
  await page.goto(`/join#i=${INVITE}&n=Ann`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("join-name").fill("Ben");
  await page.getByTestId("join-go").click();
  const banner = page.getByTestId("join-picker-banner");
  // Their PS press has not brought the picker up yet: it comes first, with the button right there.
  await expect(banner).toBeVisible({ timeout: 30_000 });
  send({ picker: true, needs_ps: true, pick_guard: { on_host: true, blocked: false, host: "Ann" } });
  await expect(banner).toContainText("Press PS to choose who you are, then pick Add User › Play quickly.");
  await expect(page.getByTestId("join-picker-ps")).toBeVisible();
  await page.getByTestId("join-picker-ps").click();
  send({ picker: true, needs_ps: false, pick_guard: { on_host: true, blocked: false, host: "Ann" } });
  await expect(page.getByTestId("join-picker-ps")).toHaveCount(0);
  await expect(banner).toHaveText("Never pick Ann's profile: it ends the game for everyone. Choose Add User › Play quickly.", { timeout: 30_000 });
  // The older hints and the guide card don't draw over the middle of the picture meanwhile.
  await expect(page.getByTestId("join-picking")).toHaveCount(0);
  await expect(page.getByTestId("join-guide")).toHaveCount(0);
  send({ picker: true, pick_guard: { on_host: true, blocked: true, host: "Ann" } });
  await expect(banner).toHaveText(
    "✕ was held back: you may be on Ann's profile, and picking it ends the game for everyone. Press left a few times to reach Add User, then press ✕.",
  );
  send({ picker: false, pick: "playing" });
  await expect(banner).toHaveCount(0);
});

test("the host ending Play Together tells the friend at once", async ({ page }) => {
  await serveJoinPage(page);
  let bye: () => void = () => {};
  await page.routeWebSocket(/\/api\/join\/ws/, (ws) => {
    ws.onMessage((m) => {
      if (typeof m !== "string" || !m.includes("hello")) return;
      ws.send(JSON.stringify({ stage: "joined", player: 2, token: "T", hevc: false }));
      bye = () => ws.send(JSON.stringify({ bye: "closed" }));
    });
  });
  await page.goto(`/join#i=${INVITE}&n=Ann`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("join-name").fill("Ben");
  await page.getByTestId("join-go").click();
  await expect(page.getByTestId("join-player")).toBeVisible({ timeout: 30_000 });
  bye();
  await expect(page.getByText("Ann closed the room.")).toBeVisible();
  await expect(page.getByTestId("join-reconnecting")).toHaveCount(0);
});

test("an invite opened in the app asks only for the name, filled in from last time", async ({ page }) => {
  await consoleSetUp(page);
  await page.addInitScript(() => window.localStorage.setItem("ps5upload.join.name", "Ben"));
  await page.route(
    (url) => url.pathname.startsWith("/api/"),
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      const body = path === "/api/version" ? { version: "10.8.0", caps: {} } : path === "/api/ps5/rp/session" ? { host: null } : {};
      await route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
    },
  );
  const hellos: Array<Record<string, unknown>> = [];
  await page.routeWebSocket(/\/api\/join\/relay/, (ws) => {
    ws.onMessage((m) => {
      if (typeof m === "string" && m.includes("hello")) {
        hellos.push((JSON.parse(m) as { hello: Record<string, unknown> }).hello);
        ws.send(JSON.stringify({ stage: "joined", player: 2, token: "APP", hevc: false }));
      }
    });
  });

  await page.goto(`/play?join=${encodeURIComponent(LINK)}`, { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("join-invite-title")).toHaveText("Join Ann's game", { timeout: 30_000 });
  await expect(page.getByTestId("join-invite-name")).toHaveValue("Ben");
  await expect(page.getByTestId("join-link")).toHaveCount(0);
  await page.getByTestId("join-invite-name").fill("Benny");
  await page.getByTestId("join-invite-go").click();
  await expect(page.getByTestId("join-player")).toHaveText("Playing at Ann's · You are Player 2", { timeout: 30_000 });
  expect(hellos[0]).toMatchObject({ name: "Benny", invite: INVITE });
  expect(await page.evaluate(() => window.localStorage.getItem("ps5upload.join.name"))).toBe("Benny");
});

// #1079: at a desktop width the top bar ("Playing at …'s · You are Player 2", the delay) was drawn
// under the room strip (your ping, the host's PS5). And a PS5 that refuses the guest's controller
// says so instead of leaving them to press PS on a TV that never answers.
test("the top bar keeps clear of the room strip, and a refused controller is said", async ({ page }) => {
  await page.setViewportSize({ width: 970, height: 600 });
  await consoleSetUp(page);
  await page.addInitScript(() => window.localStorage.setItem("ps5upload.join.name", "Ben"));
  await page.route(
    (url) => url.pathname.startsWith("/api/"),
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      const body = path === "/api/version" ? { version: "10.8.0", caps: {} } : path === "/api/ps5/rp/session" ? { host: null } : {};
      await route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
    },
  );
  let guest: WebSocketRoute | null = null;
  await page.routeWebSocket(/\/api\/join\/relay/, (ws) => {
    guest = ws;
    ws.onMessage((m) => {
      if (typeof m === "string" && m.includes("hello")) {
        ws.send(JSON.stringify({ stage: "joined", player: 2, token: "APP", hevc: false }));
      }
    });
  });
  await page.goto(`/play?join=${encodeURIComponent(LINK)}`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("join-invite-go").click({ timeout: 30_000 });
  const player = page.getByTestId("join-player");
  await expect(player).toHaveText("Playing at Ann's · You are Player 2", { timeout: 30_000 });
  const say = (v: unknown) => guest!.send(JSON.stringify(v));
  say({
    room: {
      name: "Ann's room",
      size: 4,
      players: [{ name: "Ann", seat: 1 }, { name: "Ben", seat: 2, you: true }],
      you: { rtt_ms: 28, tier: "excellent" },
      host_link: { rtt_ms: 34, tier: "excellent" },
      chat: "on",
      caps: ["chat"],
    },
  });
  say({ status: { player: 2, state: "picking_user", rtt_ms: 28, host: "Ann", pad_refused: false } });
  const strip = page.getByTestId("room-strip");
  await expect(page.getByTestId("room-strip-host")).toBeVisible();
  await expect(page.getByTestId("join-delay")).toBeVisible();
  const apart = async () => {
    const s = (await strip.boundingBox())!;
    for (const id of ["join-player", "join-delay", "join-picking"]) {
      const el = page.getByTestId(id);
      if (!(await el.isVisible())) continue;
      const b = (await el.boundingBox())!;
      const overlaps = b.x < s.x + s.width && s.x < b.x + b.width && b.y < s.y + s.height && s.y < b.y + b.height;
      expect(overlaps, `${id} under the room strip`).toBe(false);
    }
  };
  await expect.poll(async () => (await page.getByTestId("join-bar").first().evaluate((e) => getComputedStyle(e).paddingRight)) !== "12px").toBe(true);
  await apart();

  // The PS5 refuses every state: said in the bar, and nothing about picking a user.
  say({ status: { player: 2, state: "picking_user", rtt_ms: 28, host: "Ann", pad_refused: true } });
  await expect(page.getByTestId("join-pad-refused")).toHaveText(
    "Ann's PS5 isn't taking your controller: nothing you press reaches the TV. Older PS5 firmware may not support extra controllers.",
  );
  await expect(page.getByTestId("join-picking")).toHaveCount(0);
  await apart();
  // Narrower: things wrap or shorten, never slide under the strip.
  await page.setViewportSize({ width: 640, height: 600 });
  await apart();
});

test("the app joins a friend from Play, and asks before starting its own Play", async ({ page }) => {
  await consoleSetUp(page);
  await routeEngine(page, (path) => {
    let body: unknown = {};
    if (path === "/api/version") body = { version: "10.8.0", caps: {} };
    if (path === "/api/ps5/rp/session") body = { host: null };
    return body;
  });
  let relayUrl = "";
  const hellos: Array<Record<string, unknown>> = [];
  await page.routeWebSocket(/\/api\/join\/relay/, (ws) => {
    relayUrl = ws.url();
    ws.onMessage((m) => {
      if (typeof m === "string" && m.includes("hello")) {
        hellos.push((JSON.parse(m) as { hello: Record<string, unknown> }).hello);
        ws.send(JSON.stringify({ stage: "joined", player: 2, token: "APP", hevc: false }));
      }
    });
  });

  await page.goto("/play", { waitUntil: "domcontentloaded" });
  await page.getByRole("radio", { name: "Rooms" }).click({ timeout: 30_000 });
  await page.getByRole("radio", { name: "Join with a code/link" }).click();
  await page.getByTestId("join-link").fill("http://192.168.1.9:19113/join#i=bad");
  await page.getByTestId("join-app-name").fill("Ben");
  await page.getByTestId("join-app-go").click();
  await expect(page.getByText("That isn't a Play Room invite link.")).toBeVisible();
  await page.getByTestId("join-link").fill(LINK);
  await page.getByTestId("join-app-go").click();
  await expect(page.getByTestId("join-player")).toHaveText("Playing at Ann's · You are Player 2", { timeout: 30_000 });
  expect(decodeURIComponent(relayUrl)).toContain("url=ws://192.168.1.9:19113/api/join/ws");
  // 13.0 adds the device id, the room protocol and what this build can do.
  expect(hellos[0]).toMatchObject({ name: "Ben", invite: INVITE, proto: 2 });

  // One thing at a time: starting Play asks to leave Ann's game first.
  await page.getByRole("radio", { name: "Play here" }).click();
  await page.getByTestId("rp-start").click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("Starting Play leaves Ann's game. Continue?");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("radio", { name: "Rooms" }).click();
  await page.getByRole("radio", { name: "Join with a code/link" }).click();
  await expect(page.getByTestId("join-player")).toBeVisible();
});

test.describe("a friend's phone in the app", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("the buttons sit under the picture, and Full screen is easy to hit", async ({ page }) => {
    await consoleSetUp(page);
    await page.addInitScript(() => window.localStorage.setItem("ps5upload.join.name", "Ben"));
    await page.route(
      (url) => url.pathname.startsWith("/api/"),
      async (route) => {
        const path = new URL(route.request().url()).pathname;
        const body = path === "/api/version" ? { version: "10.8.0", caps: {} } : path === "/api/ps5/rp/session" ? { host: null } : {};
        await route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
      },
    );
    await page.routeWebSocket(/\/api\/join\/relay/, (ws) => {
      ws.onMessage((m) => {
        if (typeof m === "string" && m.includes("hello")) ws.send(JSON.stringify({ stage: "joined", player: 2, token: "APP", hevc: false }));
      });
    });
    await page.goto(`/play?join=${encodeURIComponent(LINK)}`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("join-invite-go").tap({ timeout: 30_000 });
    const full = page.getByTestId("join-fullscreen-below");
    await expect(full).toBeVisible({ timeout: 30_000 });
    // Big enough for a thumb, and not over the picture.
    const box = (await full.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    const stage = (await page.getByTestId("join-stage-view").boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(stage.y + stage.height - 1);
    await expect(page.getByTestId("join-leave-below")).toBeVisible();
    await full.tap();
    await expect(full).toHaveCount(0);
  });
});

/** A controller the browser has no layout for (mapping ""), `n` raw buttons: window.__pad. */
async function fakeRawController(page: Page, id: string, n = 12, axes: number[] = [0, 0, 0, 0]) {
  await page.addInitScript(
    ([id, n, axes]) => {
      const state = { buttons: new Array(n).fill(0) as number[], axes: [...axes] };
      (window as unknown as { __pad: typeof state }).__pad = state;
      navigator.getGamepads = () =>
        [
          {
            id,
            index: 0,
            connected: true,
            mapping: "",
            timestamp: performance.now(),
            axes: [...state.axes],
            buttons: state.buttons.map((v) => ({ pressed: v > 0.5, touched: v > 0, value: v })),
            vibrationActuator: null,
          },
        ] as unknown as (Gamepad | null)[];
    },
    [id, n, axes] as const,
  );
}

/** Joined at once as Player 2; the pad frames the page sends land in `frames`. */
async function joinedAsPlayer2(page: Page, frames: number[][]) {
  await page.routeWebSocket(/\/api\/join\/ws/, (ws) => {
    ws.onMessage((m) => {
      if (typeof m !== "string") {
        frames.push([...m]);
        return;
      }
      const v = JSON.parse(m) as { hello?: Record<string, unknown>; ping?: number };
      if (v.ping !== undefined) ws.send(JSON.stringify({ pong: v.ping }));
      if (!v.hello) return;
      ws.send(JSON.stringify({ stage: "joined", player: 2, token: "TOKEN-1", hevc: false }));
      ws.send(JSON.stringify({ status: { player: 2, state: "playing", rtt_ms: 12, host: "Ann" } }));
    });
  });
  await page.addInitScript(() => localStorage.setItem("ps5upload.join.guided", "1"));
  await page.goto(`/join#i=${INVITE}&n=Ann`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("join-name").fill("Ben");
  await page.getByTestId("join-go").click();
  await expect(page.getByTestId("join-player")).toHaveText("You are Player 2", { timeout: 30_000 });
}

test("a friend checks a controller nobody knows: a live view, a quick mapping, Redo", async ({ page }) => {
  await fakeRawController(page, "Mystery Pad (Vendor: 1234 Product: 5678)");
  await serveJoinPage(page);
  const frames: number[][] = [];
  await joinedAsPlayer2(page, frames);
  await expect(page.getByTestId("join-pad-unknown")).toContainText("Not on our list");

  await page.getByTestId("join-pad-unknown-check").dispatchEvent("click");
  const check = page.getByTestId("join-pad-check");
  await expect(check).toBeVisible();
  await expect(page.getByTestId("join-pad-check-kind")).toHaveAttribute("data-kind", "guess");
  // Raw button 0 plays as ✕ for now (the standard order is the guess): it lights up.
  await press(page, 0, 1);
  await expect(page.getByTestId("join-pad-test")).toHaveAttribute("data-buttons", "1");
  await press(page, 0, 0);
  // While checking, the game gets nothing from this device.
  frames.length = 0;
  await press(page, 0, 1);
  await page.waitForTimeout(300);
  expect(frames.some((f) => f[5] !== 0)).toBe(false);
  await press(page, 0, 0);

  // This pad's bottom button is raw 3, right 2, left 1, top 0; the rest skipped.
  await page.getByTestId("join-pad-learn-start").click();
  await expect(page.getByTestId("join-pad-learn-step")).toHaveText("Press the bottom face button (✕)");
  // The check's first reading is where everything rests: let it take one with nothing pressed
  // (a press before it would be taken for rest, and never seen; a slow runner showed that).
  await page.waitForTimeout(150);
  for (const b of [3, 2, 1, 0]) {
    const before = (await page.getByTestId("join-pad-learn-step").textContent()) ?? "";
    await press(page, b, 1);
    await expect(page.getByTestId("join-pad-learn-step")).not.toHaveText(before);
    await press(page, b, 0);
    // Let go for a few frames, as a hand does: the next step listens after that.
    await page.waitForTimeout(100);
  }
  while (await page.getByTestId("join-pad-learn").count()) await page.getByTestId("join-pad-learn-skip").click();
  await expect(check).toContainText("Saved for this controller on this device");
  await expect(page.getByTestId("join-pad-check-kind")).toHaveAttribute("data-kind", "saved");
  await press(page, 3, 1);
  await expect(page.getByTestId("join-pad-test")).toHaveAttribute("data-buttons", "1");
  await press(page, 3, 0);
  await expect(page.getByTestId("join-pad-learn-start")).toHaveText("Redo");

  // Back in the game: raw 3 is ✕ now.
  await page.getByTestId("join-pad-check-done").click();
  await expect(check).toHaveCount(0);
  frames.length = 0;
  await press(page, 3, 1);
  await expect.poll(() => frames.some((f) => f[5] === 1)).toBe(true);
  await press(page, 3, 0);
  // Kept on this device, under the controller's name.
  expect(await page.evaluate(() => localStorage.getItem("ps5upload.rp_pad_profiles.v1"))).toContain("Mystery Pad");
});

test("a friend's 8BitDo in D-input is told how to switch it to X-input", async ({ page }) => {
  // Chrome's reading of a Pro 2 in D-input: axes by HID usage, triggers resting at -1, hat at 9.
  await fakeRawController(page, "8BitDo Pro 2 (Vendor: 2dc8 Product: 6006)", 15, [0, 0, 0, -1, -1, 0, 0, 0, 0, 9 / 7]);
  await serveJoinPage(page);
  const frames: number[][] = [];
  await joinedAsPlayer2(page, frames);
  await expect(page.getByTestId("pad-8bitdo-hint")).toHaveText(
    "For the best result, switch your 8BitDo to X-input mode: set the switch on the back to X, then press Start.",
  );
  // Known from the table: no "not on our list", and B (raw 1, the bottom button) plays as ✕.
  await expect(page.getByTestId("join-pad-unknown")).toHaveCount(0);
  frames.length = 0;
  await press(page, 1, 1);
  await expect.poll(() => frames.some((f) => f[5] === 1)).toBe(true);
});
