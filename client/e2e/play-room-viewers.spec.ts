import { expect, test, type Page } from "@playwright/test";
import { routeEngine, seedConsole, toRoomCheck } from "./fixtures/engine";

// Viewers in Play Rooms, the host's side: people who watch and hear with no seat and no
// controller. The setting (create and live), an ask to watch, the people list in two groups,
// pause and resume, a seat for a viewer, a player made a viewer. A fake engine that keeps the
// room as the real one does (join_room_api.rs); everything muted (playwright.config.ts).

const ADDR = "192.168.1.100";
const INVITE = "00112233445566778899aabbccddeeff";
const LINK = `http://192.168.1.9:19113/join#i=${INVITE}&n=Ann`;

type Row = Record<string, unknown> & { id: number; name: string };

/** The room a fake engine keeps: players, viewers, asks, and every POST it got. */
function fakeRoom() {
  const room = {
    open: false,
    visibility: "private",
    viewersMax: 2,
    guests: [] as Row[],
    viewers: [] as Row[],
    pending: [] as Row[],
    trouble: false,
    wrongCodes: false,
    /** Invites work: Anywhere (Public can be picked). */
    anywhere: false,
    posts: [] as Array<{ path: string; body: Record<string, unknown> }>,
  };
  const viewerRow = (id: number, name: string): Row => ({
    id, name, role: "viewer", player: 0, state: "watching", connected: true, paused: false, pause: null, talk: false, can_play: true, came: "invite",
  });
  const pause = (v: Row, why: "host" | "players" | null) => Object.assign(v, { pause: why, paused: !!why, state: why ? "paused" : "watching" });
  const answer = (path: string, method: string, body: Record<string, unknown>): unknown => {
    if (method === "POST") room.posts.push({ path, body });
    const invite = { key: INVITE, code: "K7M2QX", code_display: "K7M-2QX", url: LINK, urls: [LINK], expires_in_s: 1800 };
    if (path === "/api/join/invite") {
      // A new code clears the engine's "many wrong room codes".
      if (body.new === true) room.wrongCodes = false;
      return invite;
    }
    if (path === "/api/join/open") {
      room.open = true;
      const r = (body.room ?? {}) as Record<string, unknown>;
      if (typeof r.viewers === "number") room.viewersMax = r.viewers;
      if (typeof r.visibility === "string") room.visibility = r.visibility;
    }
    if (path === "/api/join/room") {
      if (typeof body.viewers === "number") room.viewersMax = body.viewers;
      if (typeof body.visibility === "string") room.visibility = body.visibility;
    }
    if (path === "/api/join/decide") {
      const at = room.pending.findIndex((a) => a.id === body.id);
      const a = at >= 0 ? room.pending.splice(at, 1)[0] : null;
      if (a && (body.allow === "watch" || (body.allow === true && a.role === "viewer"))) room.viewers.push(viewerRow(a.id, a.name));
      return { ok: !!a };
    }
    if (path === "/api/join/viewer") {
      // "Not now" to an ask for a seat: it stops showing.
      if (body.seat_ask === false) {
        const v = room.viewers.find((x) => x.id === body.id && x.asks_seat === true);
        if (!v) return { ok: false, error: "no_ask" };
        Object.assign(v, { asks_seat: false, asks_seat_s: null });
        return { ok: true, changed: 1 };
      }
      for (const v of room.viewers) {
        if (body.all !== true && v.id !== body.id) continue;
        if (typeof body.pause === "boolean") pause(v, body.pause ? "host" : null);
        if (typeof body.talk === "boolean") v.talk = body.talk;
      }
      return { ok: true, changed: 1 };
    }
    if (path === "/api/join/seat") {
      if (body.to === "watch") {
        const at = room.guests.findIndex((g) => g.id === body.id);
        if (at >= 0) {
          const g = room.guests.splice(at, 1)[0];
          room.viewers.push(viewerRow(g.id, g.name));
        }
        return { ok: true, player: 0 };
      }
      const at = room.viewers.findIndex((v) => v.id === body.id);
      if (at >= 0) {
        const v = room.viewers.splice(at, 1)[0];
        // "seat": the lowest free one from Player 2 (as the engine does).
        const taken = room.guests.map((g) => g.player);
        const to = body.to === "seat" ? [2, 3, 4].find((n) => !taken.includes(n)) ?? 0 : (body.to as number);
        room.guests.push({ id: v.id, name: v.name, player: to, state: "playing", role: "player", caps: ["viewers"], can_watch: true });
        return { ok: true, player: to };
      }
      return { ok: true, player: body.to };
    }
    if (path === "/api/join/kick") {
      room.viewers = room.viewers.filter((v) => v.id !== body.id);
      return { ok: true };
    }
    const roomJson = {
      name: "Ann's room", visibility: room.visibility, size: 4, password: false, chat: "on", voice: "open",
      viewers_max: room.viewersMax, viewers_in: room.viewers.length, watchers: room.viewersMax,
      many_wrong_codes: room.wrongCodes,
    };
    return {
      open: room.open,
      console: ADDR,
      playing: true,
      invite,
      players_in: room.guests.length,
      guests: room.guests,
      viewers: room.viewers,
      viewers_in: room.viewers.length,
      viewers_max: room.viewersMax,
      players_trouble: room.trouble,
      pending: room.pending,
      settings: { block_system_buttons: true, max_players: 3, ...(room.anywhere ? { internet_invites: true, invites: "anywhere" } : {}) },
      max_guests: 3,
      room: roomJson,
      room_saved: { visibility: room.visibility, size: 4, viewers_max: room.viewersMax, name_default: "Ann's room", player_default: "Ann" },
    };
  };
  return { room, answer, pause };
}

async function setUp(page: Page) {
  await seedConsole(page, { wake_rp_key: "00000000000000000000000000000001" });
  const fake = fakeRoom();
  await routeEngine(page, (path, req) => {
    if (path === "/api/version") return { version: "13.0.8", caps: {} };
    if (path === "/api/ps5/rp/session") return { host: null };
    if (!path.startsWith("/api/join")) return {};
    return fake.answer(path, req.method(), req.method() === "POST" ? ((req.postDataJSON() ?? {}) as Record<string, unknown>) : {});
  });
  await page.routeWebSocket(/\/api\/ps5\/rp\/ws/, (ws) => {
    ws.onMessage((m) => {
      if ((JSON.parse(String(m)) as { host?: string }).host) ws.send(JSON.stringify({ stage: "first_frame" }));
    });
  });
  return fake;
}

const last = (posts: Array<{ path: string; body: Record<string, unknown> }>, path: string) => posts.filter((p) => p.path === path).at(-1)?.body;

test("the Viewers setting: Off to 16 when creating a room and live, with the upload line and the one-time note", async ({ page }) => {
  const { room } = await setUp(page);
  room.anywhere = true;
  await page.goto("/play", { waitUntil: "domcontentloaded" });
  await page.getByRole("radio", { name: "Play Room" }).click({ timeout: 30_000 });
  const create = page.getByTestId("room-create");
  // Viewers is one of the few settings shown without opening Advanced.
  // What the engine keeps (2), with what a viewer is and costs.
  const choice = create.getByTestId("room-viewers");
  await expect(choice.getByRole("radio")).toHaveText(["Off", ...Array.from({ length: 16 }, (_, i) => String(i + 1))]);
  // What viewers cost: about the stream's rate each (Auto: up to 15 Mbps).
  await expect(create.getByTestId("room-viewers-upload")).toHaveText("Each viewer uses about 15 Mbps of your upload (30 Mbps for 2).");
  await expect(create.getByTestId("room-viewers-golive")).toHaveCount(0);
  await expect(choice.getByTestId("room-viewers-2")).toHaveAttribute("aria-checked", "true");
  await expect(create.getByTestId("room-viewers-hint")).toContainText("Viewers watch without a controller");
  // A Private room: only people the host invited ask, so no note yet.
  await expect(create.getByTestId("room-viewers-trust")).toHaveCount(0);
  // Public: anyone can find it and may ask to watch: the note, once.
  await create.getByTestId("room-vis-public").click();
  await page.getByTestId("room-notice-accept").click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Make public" }).click();
  await expect(create.getByTestId("room-viewers-trust")).toContainText("A viewer sees everything on your PS5's screen");
  expect(await page.evaluate(() => window.localStorage.getItem("ps5upload.rooms.viewersNote"))).toBe("1");
  // Many viewers: Go live is the way for a bigger audience.
  await choice.getByTestId("room-viewers-12").click();
  await expect(create.getByTestId("room-viewers-golive")).toHaveText("For a bigger audience, use Go live.");
  await choice.getByTestId("room-viewers-3").click();
  await expect(choice.getByTestId("room-viewers-3")).toHaveAttribute("aria-checked", "true");
  await expect(create.getByTestId("room-viewers-golive")).toHaveCount(0);

  await toRoomCheck(page);
  await page.getByTestId("pt-start-invite").click();
  const panel = page.getByTestId("pt-panel");
  await expect(panel.getByTestId("pt-url")).toHaveText(LINK, { timeout: 15_000 });
  expect((last(room.posts, "/api/join/open")?.room ?? {}) as Record<string, unknown>).toMatchObject({ viewers: 3, visibility: "public" });
  await expect(panel.getByTestId("pt-viewers-title")).toHaveText("Viewers (0 of 3)");
  await expect(panel.getByTestId("pt-viewers-none")).toBeVisible();

  // Live, in Room settings: the same choice; the note does not come a second time.
  await panel.getByTestId("room-settings-toggle").click();
  const live = panel.getByTestId("room-settings-viewers");
  await expect(live.getByTestId("room-settings-viewers-3")).toHaveAttribute("aria-checked", "true");
  await expect(panel.getByTestId("room-viewers-trust")).toHaveCount(0);
  await live.getByTestId("room-settings-viewers-1").click();
  await expect.poll(() => last(room.posts, "/api/join/room")).toEqual({ addr: ADDR, viewers: 1 });
  await expect(panel.getByTestId("pt-viewers-title")).toHaveText("Viewers (0 of 1)");
  // Off: nobody may watch, and the empty group goes.
  await live.getByTestId("room-settings-viewers-0").click();
  await expect.poll(() => last(room.posts, "/api/join/room")).toEqual({ addr: ADDR, viewers: 0 });
  await expect(panel.getByTestId("pt-viewers")).toHaveCount(0);

  // On a phone the choices (they wrap) and their help stay inside the panel.
  await live.getByTestId("room-settings-viewers-2").click();
  await page.setViewportSize({ width: 360, height: 800 });
  for (const n of [0, 1, 2, 3, 4, 8, 16]) {
    const b = await live.getByTestId(`room-settings-viewers-${n}`).boundingBox();
    expect((b?.x ?? 0) + (b?.width ?? 0)).toBeLessThanOrEqual(360);
    expect(b?.x ?? -1).toBeGreaterThanOrEqual(0);
  }
});

test("an ask to watch, players and viewers in two groups, pause and resume, a seat, a player made a viewer", async ({ page }) => {
  const { room, pause } = await setUp(page);
  room.guests.push({ id: 4, name: "Sam", player: 2, state: "playing", role: "player", caps: ["viewers", "ready"], connected: true });
  await page.goto("/play", { waitUntil: "domcontentloaded" });
  await page.getByRole("radio", { name: "Play Room" }).click({ timeout: 30_000 });
  await toRoomCheck(page);
  await page.getByTestId("pt-start-invite").click();
  const panel = page.getByTestId("pt-panel");
  await expect(panel.getByTestId("pt-url")).toHaveText(LINK, { timeout: 15_000 });
  await expect(panel.getByTestId("pt-players-title")).toHaveText("Players (2 of 4)");
  await expect(panel.getByTestId("pt-viewers-title")).toHaveText("Viewers (0 of 2)");

  // Vic asks to watch: said so over the picture and in the panel, with the one-time note.
  room.pending.push({ id: 21, name: "Vic", role: "viewer", state: "asking", came: "invite" });
  await expect(page.getByTestId("pt-ask")).toContainText("Vic wants to watch", { timeout: 10_000 });
  const ask = panel.getByTestId("pt-ask-row");
  await expect(ask.getByTestId("pt-ask-what")).toHaveText("Wants to watch");
  await expect(panel.getByTestId("pt-ask-viewers-trust").or(page.getByTestId("pt-ask-overlay-viewers-trust")).first()).toContainText(
    "A viewer sees everything on your PS5's screen",
  );
  // Nothing about seats is offered for someone who only watches.
  await expect(ask.getByTestId("pt-ask-let-watch")).toHaveCount(0);
  await ask.getByTestId("pt-ask-allow").click();
  await expect.poll(() => last(room.posts, "/api/join/decide")).toEqual({ addr: ADDR, id: 21, allow: true });
  await expect(panel.getByTestId("pt-viewers-title")).toHaveText("Viewers (1 of 2)");
  await expect(panel.getByTestId("pt-players-title")).toHaveText("Players (2 of 4)");
  const vic = panel.locator('[data-testid="pt-viewer"][data-viewer="21"]');
  await expect(vic.getByTestId("pt-viewer-name")).toHaveText("Vic");
  await expect(vic.getByTestId("pt-viewer-status")).toHaveText("Watching");

  // Ola asks to play: the host lets her watch instead.
  room.pending.push({ id: 22, name: "Ola", role: "player", can_watch: true, state: "asking", came: "invite" });
  await expect(page.getByTestId("pt-ask")).toContainText("Ola wants to play with you", { timeout: 10_000 });
  await panel.getByTestId("pt-ask-let-watch").click();
  await expect.poll(() => last(room.posts, "/api/join/decide")).toEqual({ addr: ADDR, id: 22, allow: "watch" });
  await expect(panel.getByTestId("pt-viewers-title")).toHaveText("Viewers (2 of 2)");
  // Both places taken: the next one who asks to play gets a seat or a no, not a viewer's place.
  room.pending.push({ id: 23, name: "Pip", role: "player", can_watch: true, state: "asking", came: "invite" });
  await expect(panel.getByTestId("pt-ask-row")).toContainText("Pip", { timeout: 10_000 });
  await expect(panel.getByTestId("pt-ask-let-watch")).toHaveCount(0);
  await panel.getByTestId("pt-ask-deny").click();
  await expect(panel.getByTestId("pt-ask-row")).toHaveCount(0);

  // Pause and resume one viewer.
  await vic.getByTestId("pt-viewer-pause").click();
  await expect.poll(() => last(room.posts, "/api/join/viewer")).toEqual({ addr: ADDR, id: 21, pause: true });
  await expect(vic.getByTestId("pt-viewer-status")).toHaveText("Paused by you");
  await vic.getByTestId("pt-viewer-resume").click();
  await expect.poll(() => last(room.posts, "/api/join/viewer")).toEqual({ addr: ADDR, id: 21, pause: false });
  await expect(vic.getByTestId("pt-viewer-status")).toHaveText("Watching");
  // …and all of them at once.
  await panel.getByTestId("pt-viewers-pause-all").click();
  await expect.poll(() => last(room.posts, "/api/join/viewer")).toEqual({ addr: ADDR, all: true, pause: true });
  await expect(panel.getByTestId("pt-viewer-status")).toHaveText(["Paused by you", "Paused by you"]);
  await expect(panel.getByTestId("pt-viewers-pause-all")).toHaveCount(0);
  await panel.getByTestId("pt-viewers-resume-all").click();
  await expect.poll(() => last(room.posts, "/api/join/viewer")).toEqual({ addr: ADDR, all: true, pause: false });
  await expect(panel.getByTestId("pt-viewer-status")).toHaveText(["Watching", "Watching"]);
  await expect(panel.getByTestId("pt-viewers-trouble")).toHaveCount(0);

  // The engine pauses the newest viewer for the players' sake: one calm line says why.
  const ola = panel.locator('[data-testid="pt-viewer"][data-viewer="22"]');
  pause(room.viewers[1], "players");
  room.trouble = true;
  await expect(ola.getByTestId("pt-viewer-status")).toHaveText("Paused to keep the game smooth", { timeout: 10_000 });
  await expect(panel.getByTestId("pt-viewers-trouble")).toContainText("They come back by themselves");
  pause(room.viewers[1], null);
  room.trouble = false;
  await expect(panel.getByTestId("pt-viewers-trouble")).toHaveCount(0, { timeout: 10_000 });

  // On a phone: every control of the group inside 360 px, names not squeezed away.
  const wide = page.viewportSize();
  await page.setViewportSize({ width: 360, height: 800 });
  for (const b of await panel.getByTestId("pt-viewers").getByRole("button").all()) {
    const box = await b.boundingBox();
    expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(360);
  }
  expect((await vic.getByTestId("pt-viewer-name").boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(20);
  expect((await panel.getByTestId("pt-viewers-title").boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(120);
  // The keyboard reaches them in order: Pause all, then the first viewer's menu and button.
  await panel.getByTestId("pt-viewers-pause-all").focus();
  await page.keyboard.press("Tab");
  await expect(vic.getByRole("button", { name: "Vic: more" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(vic.getByTestId("pt-viewer-pause")).toBeFocused();
  if (wide) await page.setViewportSize(wide);

  // Let a viewer talk (they only listen otherwise).
  await ola.getByRole("button", { name: "Ola: more" }).click();
  await page.getByTestId("room-viewer-talk").click();
  await expect.poll(() => last(room.posts, "/api/join/viewer")).toEqual({ addr: ADDR, id: 22, talk: true });
  await expect(ola.getByTestId("pt-viewer-talk")).toHaveText("May talk");

  // Give Vic a seat: the free ones are offered (Player 2 is Sam's), never Player 1.
  await vic.getByRole("button", { name: "Vic: more" }).click();
  await expect(page.getByTestId("room-viewer-seat-2")).toHaveCount(0);
  await expect(page.getByTestId("room-viewer-seat-1")).toHaveCount(0);
  await page.getByTestId("room-viewer-seat-3").click();
  await expect.poll(() => last(room.posts, "/api/join/seat")).toEqual({ addr: ADDR, id: 21, to: 3 });
  await expect(panel.getByTestId("pt-player-3").getByTestId("pt-player-name")).toHaveText("Vic");
  await expect(panel.getByTestId("pt-players-title")).toHaveText("Players (3 of 4)");
  await expect(panel.getByTestId("pt-viewers-title")).toHaveText("Viewers (1 of 2)");

  // Make Sam a viewer: his seat is free again.
  await panel.getByTestId("pt-player-2").getByRole("button", { name: "Sam: more" }).click();
  await page.getByTestId("room-player-watch").click();
  await expect.poll(() => last(room.posts, "/api/join/seat")).toEqual({ addr: ADDR, id: 4, to: "watch" });
  await expect(panel.getByTestId("pt-viewers-title")).toHaveText("Viewers (2 of 2)");
  await expect(panel.locator('[data-testid="pt-viewer"][data-viewer="4"]').getByTestId("pt-viewer-name")).toHaveText("Sam");
  await expect(panel.getByTestId("pt-players-title")).toHaveText("Players (2 of 4)");
  // The viewers' places are full: Vic (a player now) is not offered "Make a viewer".
  await panel.getByTestId("pt-player-3").getByRole("button", { name: "Vic: more" }).click();
  await expect(page.getByTestId("room-player-remove")).toBeVisible();
  await expect(page.getByTestId("room-player-watch")).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Remove a viewer, by id (with the choice to block, as for a player).
  await ola.getByRole("button", { name: "Ola: more" }).click();
  await page.getByTestId("room-viewer-remove").click();
  await expect(page.getByRole("alertdialog")).toContainText("Remove Ola? They stop watching now.");
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove", exact: true }).click();
  await expect.poll(() => last(room.posts, "/api/join/kick")).toEqual({ addr: ADDR, id: 22 });
  await expect(panel.getByTestId("pt-viewers-title")).toHaveText("Viewers (1 of 2)");
});

async function go(page: Page, path: string): Promise<void> {
  await page.evaluate((p) => {
    window.history.pushState({}, "", p);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, path);
}

test("a viewer asks for a seat: on their row, over the picture, away from Play; Give a seat or Not now", async ({ page }) => {
  const { room } = await setUp(page);
  room.guests.push({ id: 4, name: "Sam", player: 2, state: "playing", role: "player", caps: ["viewers"], can_watch: true, connected: true });
  // Old's app is too old to watch: the engine says so (`can_watch: false`).
  room.guests.push({ id: 5, name: "Old", player: 3, state: "playing", role: "player", caps: [], can_watch: false, connected: true });
  await page.goto("/play", { waitUntil: "domcontentloaded" });
  await page.getByRole("radio", { name: "Play Room" }).click({ timeout: 30_000 });
  await toRoomCheck(page);
  await page.getByTestId("pt-start-invite").click();
  const panel = page.getByTestId("pt-panel");
  await expect(panel.getByTestId("pt-url")).toHaveText(LINK, { timeout: 15_000 });
  room.viewers.push({ id: 21, name: "Vic", role: "viewer", player: 0, state: "watching", connected: true, paused: false, pause: null, talk: false, can_play: true, came: "invite", asks_seat: false, asks_seat_s: null });
  const vic = panel.locator('[data-testid="pt-viewer"][data-viewer="21"]');
  await expect(vic.getByTestId("pt-viewer-name")).toHaveText("Vic", { timeout: 10_000 });
  await expect(vic.getByTestId("pt-viewer-asks-seat")).toHaveCount(0);

  // "Make a viewer" only for a player the engine says can watch.
  await panel.getByTestId("pt-player-3").getByRole("button", { name: "Old: more" }).click();
  await expect(page.getByTestId("room-player-remove")).toBeVisible();
  await expect(page.getByTestId("room-player-watch")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await panel.getByTestId("pt-player-2").getByRole("button", { name: "Sam: more" }).click();
  await expect(page.getByTestId("room-player-watch")).toBeVisible();
  await page.keyboard.press("Escape");

  // Vic asks: on their row, and over the picture.
  Object.assign(room.viewers[0], { asks_seat: true, asks_seat_s: 2 });
  await expect(vic.getByTestId("pt-viewer-asks-seat")).toHaveText("Asks for a seat", { timeout: 10_000 });
  await expect(page.getByTestId("pt-seat-ask-line")).toHaveText("Vic is watching and asks for a seat");
  // Not now (on the row): the engine is told, and the ask goes everywhere.
  await vic.getByTestId("pt-viewer-seat-ask-no").click();
  await expect.poll(() => last(room.posts, "/api/join/viewer")).toEqual({ addr: ADDR, id: 21, seat_ask: false });
  await expect(vic.getByTestId("pt-viewer-asks-seat")).toHaveCount(0);
  await expect(page.getByTestId("pt-seat-ask")).toHaveCount(0);

  // Asked again while the host is on another screen: a notification and the box over the app.
  await go(page, "/tasks");
  Object.assign(room.viewers[0], { asks_seat: true, asks_seat_s: 1 });
  const away = page.getByTestId("rp-asks-host");
  await expect(away.getByTestId("pt-seat-ask-line")).toHaveText("Vic is watching and asks for a seat", { timeout: 10_000 });
  await page.getByRole("button", { name: "Open notifications" }).filter({ visible: true }).first().click();
  await expect(page.getByTestId("notifications-panel").filter({ visible: true })).toContainText("Vic is watching and asks for a seat");
  await page.keyboard.press("Escape");
  // Give a seat: the lowest free one (Player 4: Sam has 2, Old 3), never Player 1.
  await away.getByTestId("pt-seat-ask-give").click();
  await expect.poll(() => last(room.posts, "/api/join/seat")).toEqual({ addr: ADDR, id: 21, to: "seat" });
  await expect(away.getByTestId("pt-seat-ask")).toHaveCount(0, { timeout: 10_000 });
  await go(page, "/play");
  await expect(panel.getByTestId("pt-player-4").getByTestId("pt-player-name")).toHaveText("Vic", { timeout: 10_000 });
});

test("many wrong room codes: the host is told and makes a new code in one press", async ({ page }) => {
  const { room } = await setUp(page);
  await page.goto("/play", { waitUntil: "domcontentloaded" });
  await page.getByRole("radio", { name: "Play Room" }).click({ timeout: 30_000 });
  await toRoomCheck(page);
  await page.getByTestId("pt-start-invite").click();
  const panel = page.getByTestId("pt-panel");
  await expect(panel.getByTestId("pt-url")).toHaveText(LINK, { timeout: 15_000 });
  await expect(panel.getByTestId("pt-many-wrong-codes")).toHaveCount(0);
  room.wrongCodes = true;
  const warn = panel.getByTestId("pt-many-wrong-codes");
  await expect(warn).toContainText("Many wrong room codes were tried. Make a new code?", { timeout: 10_000 });
  await warn.getByTestId("pt-many-wrong-codes-new").click();
  await expect.poll(() => room.posts.some((p) => p.path === "/api/join/invite" && p.body.new === true)).toBe(true);
  await expect(warn).toHaveCount(0, { timeout: 10_000 });
});
