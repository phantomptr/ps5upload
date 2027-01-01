import { expect, test, type Page } from "@playwright/test";
import { routeEngine } from "./fixtures/engine";

// Esc in full screen with the keyboard and mouse captured (#1414): a quick Esc is the game's, and
// full screen and the capture stay; holding it leaves. The Windows app fills the screen with its
// window, where a web view ends the pointer lock on Esc by itself. Headless Chromium never does
// that, so the page here gets a web view that behaves as headed Chromium was measured to with real
// key presses: the lock ends and the page sees neither the keydown nor the keyup.

type WebView =
  | "browser"
  | "takes_esc"
  | "takes_first_down"
  | "ends_lock_after_keydown"
  | "app_keeps_esc"
  // As takes_esc, and a lock asked for after that Esc is refused, as the web view does for a good
  // second. Here until the test says that time is over (`__seen.refuse = false`), so nothing
  // depends on the clock.
  | "refuses_lock"
  // As refuses_lock, and the cursor really goes where the app sends it: the test moves the mouse
  // there (`__moveCursor`), and the app hears of it only then.
  | "moves_cursor";

interface Seen {
  windowFull: boolean;
  keepEsc: boolean;
  locks: number;
  /** Times the app sent the cursor somewhere. */
  warps: number;
  /** The web view refuses a new lock. */
  refuse: boolean;
  /** Times the stream bar showed since watchBar. */
  bar: number;
}

interface Engine {
  pads: number[];
  reports: number[][];
  /** The PS5 ends the stream. */
  end: () => void;
}

async function app(page: Page, view: WebView): Promise<Engine> {
  const engine: Engine = { pads: [], reports: [], end: () => {} };
  await page.addInitScript((view) => {
    const ua = navigator.userAgent.replace(/\([^)]*\)/, "(Windows NT 10.0; Win64; x64)");
    Object.defineProperty(navigator, "userAgent", { get: () => ua });
    window.localStorage.setItem("ps5upload.host", "192.168.1.100");
    window.localStorage.setItem(
      "ps5upload.roster.v1",
      JSON.stringify({
        active_id: "p1",
        profiles: [
          { id: "p1", name: "Living room", host: "192.168.1.100", wake_regist_key: "00112233", wake_rp_key: "00000000000000000000000000000001" },
        ],
      }),
    );
    const w = window as unknown as Record<string, unknown>;
    // Whether the page has been told of the lock (see `locked` below).
    document.addEventListener("pointerlockchange", () => (w.__lockHeard = !!document.pointerLockElement));
    if (view === "browser") {
      // The browser's own full screen, and its keyboard lock.
      const keys: unknown[] = [];
      w.__keyLock = keys;
      const keyboard = { lock: async (codes?: string[]) => void keys.push(codes ?? "all"), unlock: () => void keys.push("none") };
      Object.defineProperty(navigator, "keyboard", { get: () => keyboard });
      return;
    }
    // The app's native side: the window's full screen, and Esc as WebView2 hands it over.
    const callbacks = new Map<number, (e: unknown) => void>();
    const listeners = new Map<string, number>();
    const seen = { windowFull: false, keepEsc: false, locks: 0, warps: 0, refuse: false, bar: 0 };
    w.__seen = seen;
    const takesEsc = view === "takes_esc" || view === "refuses_lock" || view === "moves_cursor";
    let id = 0;
    w.__TAURI_INTERNALS__ = {
      invoke: async (cmd: string, args: Record<string, unknown>) => {
        if (cmd === "plugin:window|set_fullscreen") seen.windowFull = !!args.value;
        if (cmd === "capture_guard_set") seen.keepEsc = !!args.on && !!args.keepEsc;
        if (cmd === "plugin:window|set_cursor_position") {
          seen.warps++;
          const to = (args.value as { position: { x: number; y: number } }).position;
          if (view === "moves_cursor") await (w.__moveCursor as (x: number, y: number) => Promise<void>)(to.x, to.y);
        }
        if (cmd === "plugin:event|listen") listeners.set(String(args.event), Number(args.handler));
        return null;
      },
      transformCallback: (fn: (e: unknown) => void) => {
        callbacks.set(++id, fn);
        return id;
      },
      unregisterCallback: () => {},
      convertFileSrc: (p: string) => p,
      metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
      plugins: {},
    };
    w.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
    document.addEventListener("pointerlockchange", () => document.pointerLockElement && seen.locks++);
    const lock = Element.prototype.requestPointerLock;
    Element.prototype.requestPointerLock = function (this: Element) {
      if (seen.refuse)
        return Promise.reject(new DOMException("The user has exited the lock before this request was completed.", "NotAllowedError"));
      return lock.call(this);
    };

    let eaten = false;
    let kept = false;
    const swallow = (e: Event) => {
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    const toApp = (down: boolean, repeat: boolean) =>
      callbacks.get(listeners.get("capture-guard-esc") ?? -1)?.({ event: "capture-guard-esc", id: 0, payload: { down, repeat } });
    window.addEventListener(
      "keydown",
      (e) => {
        if (e.code !== "Escape" || !e.isTrusted) return;
        if (view === "app_keeps_esc" && (kept || seen.keepEsc)) {
          swallow(e);
          toApp(true, kept);
          kept = true;
          return;
        }
        if (eaten && takesEsc) return swallow(e);
        if (!document.pointerLockElement) return;
        document.exitPointerLock();
        if (view === "refuses_lock" || view === "moves_cursor") seen.refuse = true;
        if (view === "ends_lock_after_keydown") return;
        eaten = true;
        swallow(e);
      },
      true,
    );
    window.addEventListener(
      "keyup",
      (e) => {
        if (e.code !== "Escape" || !e.isTrusted) return;
        if (kept) {
          kept = false;
          swallow(e);
          toApp(false, false);
        } else if (eaten) {
          eaten = false;
          swallow(e);
        }
      },
      true,
    );
  }, view);
  await routeEngine(page, (path) => {
    if (path === "/api/version") return { version: "10.2.1", caps: {} };
    if (path === "/api/ps5/status")
      return { command_count: 1, instance_id: 1, prior_instance: "clean", ps5_kernel: "r229358/releases/13.60", ucred_elevated: true, version: "10.2.1" };
    if (path === "/api/ps5/rp/session") return { host: null };
    if (path === "/api/ps5/vinput/caps") return { supported: true, mouse: true, keyboard: true, open: false, backend: "ps5" };
    return {};
  });
  await page.routeWebSocket(/\/api\/ps5\/rp\/ws/, (ws) => {
    engine.end = () => {
      ws.send(JSON.stringify({ stage: "ended", reason: "Server shutting down" }));
      void ws.close({ code: 1000, reason: "ended" });
    };
    ws.onMessage((m) => {
      if (typeof m !== "string") {
        const b = [...new Uint8Array(m as Buffer)];
        if (b[0] === 8) engine.reports.push(b.slice(1));
        return;
      }
      const msg = JSON.parse(m) as { host?: string; pad?: { buttons: number }; kbm?: { on: boolean } };
      if (msg.host) ws.send(JSON.stringify({ stage: "first_frame" }));
      if (msg.pad) engine.pads.push(msg.pad.buttons);
      if (msg.kbm) ws.send(JSON.stringify({ kbm: { on: msg.kbm.on, mouse: msg.kbm.on, keyboard: msg.kbm.on, err: null, reason: null } }));
    });
  });
  return engine;
}

/** Playing in full screen in this mode, the picture clicked. */
async function playFull(page: Page, mode: "native" | "mixed" | "controller") {
  await page.goto("/play", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Play", exact: true })).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("rp-start").click();
  const stage = page.getByTestId("rp-stage").filter({ visible: true });
  await expect(stage).toBeVisible();
  // The bar hides after a moment and takes no mouse then; hover() alone moves none until it does, and
  // waited for ever on a busy computer. Moving over the picture brings it back, as for a person.
  const overBar = async () => {
    await stage.hover();
    await page.getByTestId("rp-toolbar").hover();
  };
  if (mode !== "controller") {
    await overBar();
    await page.getByTestId("rp-settings-button").click();
    await page.getByTestId("rp-settings-tab-controls").click();
    await page.getByTestId(`rp-kbm-mode-${mode}`).click();
    await page.getByTestId("rp-settings-close").click();
  }
  await overBar();
  await page.getByTestId("rp-fullscreen").click();
  await expect(stage).toHaveAttribute("data-full", "bar");
  await clickPicture(page);
  await expect.poll(() => locked(page)).toBe(true);
  return stage;
}

const clickPicture = async (page: Page) => {
  const box = (await page.getByTestId("rp-stage").filter({ visible: true }).boundingBox())!;
  await page.mouse.click(box.x + 40, box.y + box.height - 40);
};
/** The picture has the pointer lock, and the page has been told. The element is set a moment
 *  before the event comes; an Esc pressed in between ends a lock the page never heard of, and the
 *  page cannot say whose key that was (seen as one test in fifteen failing on a busy computer). */
const locked = (page: Page) =>
  page.evaluate(() => !!document.pointerLockElement && (window as unknown as { __lockHeard?: boolean }).__lockHeard === true);
const seen = (page: Page) => page.evaluate(() => ({ ...(window as unknown as { __seen: Seen }).__seen }));
const keysOf = (r: number[]) => r.slice(8).filter((k) => k !== 0);
/** Times this HID key went down on the PS5's keyboard. */
const presses = (e: Engine, key: number) =>
  e.reports.filter((r, i) => keysOf(r).includes(key) && !(i > 0 && keysOf(e.reports[i - 1]).includes(key))).length;
/** Times this bit of a report's byte came on: a mouse button (byte 0) or a modifier key (byte 1). */
const cameOn = (e: Engine, byte: number, bit: number) =>
  e.reports.filter((r, i) => r[byte] & bit && !(i > 0 && e.reports[i - 1][byte] & bit)).length;
/** How far the PS5's mouse was moved to the right, over everything sent so far. */
const turned = (e: Engine) => e.reports.reduce((n, r) => n + new DataView(Uint8Array.from(r).buffer).getInt16(2, true), 0);
const ESC = 0x29;
const KEY_W = 0x1a;

/** Left Ctrl pressed and let go: a key that asks for no lock, and whose report carries every
 *  movement gathered before it. `turned` is complete up to here once it has arrived. */
async function mark(page: Page, e: Engine) {
  const n = cameOn(e, 1, 1);
  await page.keyboard.press("ControlLeft");
  await expect.poll(() => cameOn(e, 1, 1)).toBe(n + 1);
  return turned(e);
}

/** One frame of the page: every move sent before it has been read. */
const frame = (page: Page) => page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => r())));

/** A quick Esc with the lock held: the web view ends the lock, and the PS5 gets the key. */
async function escTakesLock(page: Page, e: Engine) {
  const n = presses(e, ESC);
  await page.keyboard.press("Escape");
  await expect.poll(() => presses(e, ESC)).toBe(n + 1);
  expect(await locked(page)).toBe(false);
}

/** From now on, counts every time the stream bar shows, however briefly. */
const watchBar = (page: Page) =>
  page.evaluate(() => {
    const bar = document.querySelector('[data-testid="rp-toolbar"]')!;
    const s = (window as unknown as { __seen: Seen }).__seen;
    s.bar = 0;
    new MutationObserver((changes) => {
      if (bar.className.includes("opacity-100") || changes.some((c) => c.oldValue?.includes("opacity-100"))) s.bar++;
    }).observe(bar, { attributes: true, attributeFilter: ["class"], attributeOldValue: true });
  });

for (const view of ["takes_esc", "ends_lock_after_keydown", "app_keeps_esc"] as const) {
  test(`Keyboard & mouse in full screen: a quick Esc is the game's, held it leaves (web view: ${view})`, async ({ page }) => {
    const engine = await app(page, view);
    const stage = await playFull(page, "native");
    expect((await seen(page)).windowFull).toBe(true);
    engine.reports.length = 0;

    for (let i = 1; i <= 3; i++) {
      await page.keyboard.press("Escape", { delay: 60 });
      await expect.poll(() => presses(engine, ESC)).toBe(i);
      await page.waitForTimeout(250);
    }
    expect(presses(engine, ESC)).toBe(3);
    expect(keysOf(engine.reports[engine.reports.length - 1])).toEqual([]);
    await expect(stage).toHaveAttribute("data-full", "bar");
    expect((await seen(page)).windowFull).toBe(true);
    // The app kept Esc from the web view: the mouse was never let go.
    if (view === "app_keeps_esc") expect(await seen(page)).toMatchObject({ locks: 1, keepEsc: true });

    // The next key is the game's too, and the mouse is captured again.
    await page.keyboard.press("KeyW", { delay: 60 });
    await expect.poll(() => presses(engine, KEY_W)).toBe(1);
    await expect.poll(() => locked(page)).toBe(true);

    // Held it leaves, and the keyboard and mouse are this computer's.
    await page.keyboard.down("Escape");
    // The key repeats while it is held.
    const repeat = setInterval(() => void page.keyboard.down("Escape").catch(() => {}), 100);
    try {
      if (view === "takes_esc") {
        // Nothing reaches the page here while the key stays down; the next hold is seen.
        await page.waitForTimeout(400);
        await page.keyboard.up("Escape");
        await page.keyboard.down("Escape");
      }
      await expect(stage).not.toHaveAttribute("data-full", "bar", { timeout: 3_000 });
    } finally {
      clearInterval(repeat);
    }
    await page.keyboard.up("Escape");
    expect((await seen(page)).windowFull).toBe(false);
    await expect.poll(() => locked(page)).toBe(false);
    const w = presses(engine, KEY_W);
    await page.keyboard.press("KeyW", { delay: 60 });
    await page.waitForTimeout(200);
    expect(presses(engine, KEY_W)).toBe(w);
  });
}

test("only the first keydown taken: holding Esc still leaves in one go", async ({ page }) => {
  await app(page, "takes_first_down");
  const stage = await playFull(page, "native");
  await page.keyboard.down("Escape");
  await page.waitForTimeout(300);
  await page.keyboard.down("Escape"); // the key repeats
  await expect(stage).not.toHaveAttribute("data-full", "bar", { timeout: 3_000 });
  await page.keyboard.up("Escape");
  expect((await seen(page)).windowFull).toBe(false);
});

test("after a quick Esc the mouse is still the game's: no menu bar, and the cursor is kept off the edge (#1414)", async ({ page }) => {
  const engine = await app(page, "takes_esc");
  await playFull(page, "native");
  // The bar goes away by itself first: only a move after Esc may not bring it back.
  await expect(page.getByTestId("rp-toolbar")).toHaveCSS("opacity", "0", { timeout: 6_000 });
  await page.keyboard.press("Escape");
  await expect.poll(() => presses(engine, ESC)).toBe(1);
  expect(await locked(page)).toBe(false);

  const box = (await page.getByTestId("rp-stage").filter({ visible: true }).boundingBox())!;
  const y = box.y + box.height / 2;
  // The click was in the corner: into the middle first, and past the wait for a cursor put back.
  await page.mouse.move(box.x + box.width / 2, y, { steps: 4 });
  await page.waitForTimeout(400);
  const before = (await seen(page)).warps;
  await page.mouse.move(box.x + box.width / 2 - 120, y, { steps: 6 });
  await page.waitForTimeout(400);
  // Read once, not waited for: the bar goes away by itself after a moment.
  expect(await page.getByTestId("rp-toolbar").evaluate((e) => getComputedStyle(e).opacity)).toBe("0");
  expect((await seen(page)).warps).toBe(before);
  await page.mouse.move(box.x + 20, y, { steps: 8 });
  await expect.poll(async () => (await seen(page)).warps).toBeGreaterThan(before);
});

test("one click takes the mouse again after a quick Esc", async ({ page }) => {
  const engine = await app(page, "takes_esc");
  const stage = await playFull(page, "native");
  await page.keyboard.press("Escape");
  await expect.poll(() => presses(engine, ESC)).toBe(1);
  expect(await locked(page)).toBe(false);
  await clickPicture(page);
  await expect.poll(() => locked(page)).toBe(true);
  await expect(stage).toHaveAttribute("data-full", "bar");
});

test("the lock refused after Esc: no menu bar, and the cursor kept off the edge, until a key gets the lock back (#1414)", async ({
  page,
}) => {
  const engine = await app(page, "refuses_lock");
  const stage = await playFull(page, "native");
  await expect(page.getByTestId("rp-toolbar")).toHaveCSS("opacity", "0", { timeout: 6_000 });
  await escTakesLock(page, engine);
  await watchBar(page);

  // W right after Esc is the game's key, and the lock it asks for is refused.
  await page.keyboard.press("KeyW", { delay: 60 });
  await expect.poll(() => presses(engine, KEY_W)).toBe(1);
  // Past the app's wait for a lock, however long that takes here.
  await page.waitForTimeout(400);
  expect(await locked(page)).toBe(false);

  // The mouse is still the game's: no bar with its movement, hidden, and put back before the edge.
  const box = (await stage.boundingBox())!;
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width / 2, y, { steps: 4 });
  await page.mouse.move(box.x + box.width / 2 - 120, y, { steps: 6 });
  const before = (await seen(page)).warps;
  await page.mouse.move(box.x + 20, y, { steps: 8 });
  await expect.poll(async () => (await seen(page)).warps).toBeGreaterThan(before);
  await expect(stage).toHaveAttribute("data-mouse-grab", "");
  // Read once, not waited for: the bar is away now, and it never showed since Esc.
  expect(await page.getByTestId("rp-toolbar").evaluate((e) => getComputedStyle(e).opacity)).toBe("0");
  expect((await seen(page)).bar).toBe(0);

  // The web view's time is over: the next key gets the lock back, and the bar never showed.
  await page.evaluate(() => {
    (window as unknown as { __seen: Seen }).__seen.refuse = false;
  });
  await page.keyboard.press("KeyA", { delay: 60 });
  await expect.poll(() => locked(page)).toBe(true);
  expect((await seen(page)).bar).toBe(0);
  await expect(stage).toHaveAttribute("data-full", "bar");
  await expect(stage).not.toHaveAttribute("data-mouse-grab");
});

test("the lock back with the next key: the menu bar does not flash before it comes (#1414)", async ({ page }) => {
  const engine = await app(page, "takes_esc");
  const stage = await playFull(page, "native");
  await expect(page.getByTestId("rp-toolbar")).toHaveCSS("opacity", "0", { timeout: 6_000 });
  await escTakesLock(page, engine);
  // The mouse moved a moment ago: the bar would show if anything let it.
  const box = (await stage.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
  await watchBar(page);
  await page.keyboard.press("KeyW", { delay: 60 });
  await expect.poll(() => locked(page)).toBe(true);
  expect((await seen(page)).bar).toBe(0);
});

test("a double click after Esc is the game's: full screen stays (#1414)", async ({ page }) => {
  const engine = await app(page, "refuses_lock");
  const stage = await playFull(page, "native");
  await escTakesLock(page, engine);
  const box = (await stage.boundingBox())!;
  const clicks = cameOn(engine, 0, 1);
  // Below the card in the middle, which keeps its own clicks, and above the outer part of the picture.
  await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height * 0.8);
  // Both presses are the PS5 mouse's…
  await expect.poll(() => cameOn(engine, 0, 1)).toBe(clicks + 2);
  // …and neither of them a way out of full screen (that is double click with a free cursor).
  await page.waitForTimeout(300);
  await expect(stage).toHaveAttribute("data-full", "bar");
  expect((await seen(page)).windowFull).toBe(true);
});

test("turning on and on after Esc: the cursor is put back again and again, and only its jumps turn nothing (#1414)", async ({
  page,
}) => {
  // The computer's cursor: where it is, and the jump the app has asked for and waits for.
  const cursor = { x: 0, y: 0 };
  const asked: { jump: { x: number; y: number; done: () => void } | null } = { jump: null };
  await page.exposeFunction("__moveCursor", (x: number, y: number) => new Promise<void>((done) => (asked.jump = { x, y, done })));
  const go = async (x: number, y: number) => {
    cursor.x = x;
    cursor.y = y;
    await page.mouse.move(x, y);
    await frame(page);
  };
  const engine = await app(page, "moves_cursor");
  const stage = await playFull(page, "native");
  await escTakesLock(page, engine);

  const box = (await stage.boundingBox())!;
  await go(box.x + box.width / 2, box.y + box.height / 2);
  // Something over the picture that keeps its pointer moves to itself, as the app's panels do:
  // the mouse turns the game over it all the same.
  await stage.evaluate((el) => {
    const over = document.createElement("div");
    over.style.cssText = "position:absolute;inset:0;z-index:50";
    over.addEventListener("pointermove", (e) => e.stopPropagation());
    el.appendChild(over);
  });
  const from = await mark(page, engine);
  const before = (await seen(page)).warps;

  // Twice the screen's width to the left, a little at a time.
  const step = 25;
  const steps = Math.ceil((box.width * 2) / step);
  let leftmost = cursor.x;
  for (let i = 0; i < steps; ) {
    await go(cursor.x - step, cursor.y);
    i++;
    leftmost = Math.min(leftmost, cursor.x);
    const j = asked.jump;
    if (!j) continue;
    // The mouse does not stop while the cursor is on its way: one more step, then the jump.
    if (i < steps) {
      await go(cursor.x - step, cursor.y);
      i++;
      leftmost = Math.min(leftmost, cursor.x);
    }
    asked.jump = null;
    await go(j.x, j.y);
    j.done();
  }
  expect((await mark(page, engine)) - from).toBe(-step * steps);
  // Put back several times, and never near the screen's edge.
  expect((await seen(page)).warps - before).toBeGreaterThanOrEqual(3);
  expect(leftmost).toBeGreaterThan(box.x + box.width * 0.05);
  expect(await locked(page)).toBe(false);
});

test("a cursor the app cannot put back: the mouse still turns the view near the edge, and it is tried once (#1414)", async ({
  page,
}) => {
  // This web view says yes to the app and leaves the cursor where it is.
  const engine = await app(page, "refuses_lock");
  const stage = await playFull(page, "native");
  await escTakesLock(page, engine);

  const box = (await stage.boundingBox())!;
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width / 2, y);
  await frame(page);
  const before = (await seen(page)).warps;
  // Into the outer part of the picture: the app sends the cursor back, and nothing happens.
  await page.mouse.move(box.x + 180, y);
  await expect.poll(async () => (await seen(page)).warps).toBe(before + 1);
  const from = await mark(page, engine);
  // On towards the edge, for longer than the app waits for the cursor to show up (half a second).
  for (let x = 170; x >= 20; x -= 10) {
    await page.mouse.move(box.x + x, y);
    await page.waitForTimeout(60);
  }
  expect((await mark(page, engine)) - from).toBe(-160);
  // To the middle and out again: the app knows by now, and leaves the cursor alone.
  await page.mouse.move(box.x + box.width / 2, y);
  await frame(page);
  await page.mouse.move(box.x + 100, y);
  await page.waitForTimeout(300);
  expect((await seen(page)).warps).toBe(before + 1);
});

test("nobody is stuck while the lock is gone: Ctrl+Alt gives the mouse back with the keys off the picture (#1414)", async ({
  page,
}) => {
  const engine = await app(page, "refuses_lock");
  const stage = await playFull(page, "native");
  await escTakesLock(page, engine);
  await expect(stage).toHaveAttribute("data-mouse-grab", "");

  // The keys go to something else on the page, as in the Windows report this safety net is for:
  // nothing of the picture's own hears Ctrl+Alt then. The safety net reads it page-wide, and gives
  // the keys back to the picture once; that can fall between the two keys, and a press that is
  // half on the page and half on the picture counts for nothing, so the next one does.
  await page.evaluate(() => {
    const other = document.createElement("button");
    document.body.appendChild(other);
    other.focus();
  });
  await expect(async () => {
    await page.keyboard.down("Control");
    await page.keyboard.down("Alt");
    await page.keyboard.up("Alt");
    await page.keyboard.up("Control");
    // The cursor shows.
    await expect(stage).not.toHaveAttribute("data-mouse-grab", { timeout: 500 });
  }).toPass({ timeout: 10_000 });
  // The bar is back, and nothing sends the cursor anywhere.
  await expect(page.getByTestId("rp-toolbar")).toHaveCSS("opacity", "1");
  const box = (await stage.boundingBox())!;
  const before = (await seen(page)).warps;
  await page.mouse.move(box.x + 20, box.y + box.height / 2, { steps: 4 });
  await page.waitForTimeout(300);
  expect((await seen(page)).warps).toBe(before);
  await stage.focus();
  await page.keyboard.press("KeyW", { delay: 60 });
  await page.waitForTimeout(200);
  expect(presses(engine, KEY_W)).toBe(0);
});

test("the other ways out while the lock is gone: a hidden window, a text box, a window that changes size, the stream ending (#1414)", async ({
  page,
}) => {
  const engine = await app(page, "refuses_lock");
  await playFull(page, "native");
  const stage = page.getByTestId("rp-stage").filter({ visible: true });
  const cursorHidden = () => expect(stage).toHaveAttribute("data-mouse-grab", "");
  const cursorShown = () => expect(stage).not.toHaveAttribute("data-mouse-grab");
  /** The mouse taken again with a click, and its lock ended again by the web view. */
  const again = async () => {
    await page.evaluate(() => {
      (window as unknown as { __seen: Seen }).__seen.refuse = false;
    });
    await clickPicture(page);
    await expect.poll(() => locked(page)).toBe(true);
    await escTakesLock(page, engine);
    await cursorHidden();
  };
  await escTakesLock(page, engine);
  await cursorHidden();

  // The window is hidden.
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    delete (document as unknown as { visibilityState?: string }).visibilityState;
  });
  await cursorShown();
  await again();

  // A text box takes the keys.
  await page.evaluate(() => {
    const box = document.createElement("input");
    document.body.appendChild(box);
    box.focus();
    box.remove();
  });
  await cursorShown();
  await again();

  // The window changes size: the picture the cursor was kept in is not the same any more.
  await page.setViewportSize({ width: 1200, height: 700 });
  await cursorShown();
  await again();

  // The PS5 ends the stream: back on the page, with the cursor.
  engine.end();
  await expect(stage).not.toHaveAttribute("data-full", "bar");
  await cursorShown();
  expect((await seen(page)).windowFull).toBe(false);

  // After all of them the cursor is the person's: nothing sends it anywhere.
  const box = (await stage.boundingBox())!;
  const before = (await seen(page)).warps;
  await page.mouse.move(box.x + 10, box.y + box.height / 2, { steps: 4 });
  await page.waitForTimeout(300);
  expect((await seen(page)).warps).toBe(before);
});

test("controller mode with the mouse captured: a quick Esc is Circle, once, in full screen", async ({ page }) => {
  const engine = await app(page, "takes_esc");
  const stage = await playFull(page, "controller");
  engine.pads.length = 0;
  await page.keyboard.press("Escape");
  await expect.poll(() => engine.pads.filter((b, i) => b & 2 && !(engine.pads[i - 1] & 2)).length).toBe(1);
  await expect.poll(() => engine.pads[engine.pads.length - 1]).toBe(0);
  await page.waitForTimeout(300);
  expect(engine.pads.filter((b, i) => b & 2 && !(engine.pads[i - 1] & 2)).length).toBe(1);
  await expect(stage).toHaveAttribute("data-full", "bar");
});

test("nobody is stuck: Ctrl+Alt gives them back and the next Esc leaves; another window in front gives them back", async ({
  page,
}) => {
  const engine = await app(page, "takes_esc");
  const stage = await playFull(page, "native");
  await page.keyboard.press("Escape");
  await expect.poll(() => presses(engine, ESC)).toBe(1);

  // The keyboard is still the PS5's, without a captured mouse: Ctrl+Alt works all the same.
  await page.keyboard.down("Control");
  await page.keyboard.down("Alt");
  await page.keyboard.up("Alt");
  await page.keyboard.up("Control");
  await page.keyboard.press("KeyW", { delay: 60 });
  await page.waitForTimeout(200);
  expect(presses(engine, KEY_W)).toBe(0);
  await expect(stage).toHaveAttribute("data-full", "bar");
  await expect(stage).not.toHaveAttribute("data-mouse-grab");
  await page.keyboard.press("Escape");
  await expect(stage).not.toHaveAttribute("data-full", "bar");
  expect(presses(engine, ESC)).toBe(1);

  // Again, and the window loses the focus after a quick Esc.
  await page.getByTestId("rp-toolbar").hover();
  await page.getByTestId("rp-fullscreen").click();
  await clickPicture(page);
  await expect.poll(() => locked(page)).toBe(true);
  await page.keyboard.press("Escape");
  await expect.poll(() => presses(engine, ESC)).toBe(2);
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await page.keyboard.press("KeyW", { delay: 60 });
  await page.waitForTimeout(200);
  expect(presses(engine, KEY_W)).toBe(0);
  await expect(page.getByTestId("rp-stage").filter({ visible: true })).not.toHaveAttribute("data-mouse-grab");
});

test("in a browser Esc stays the page's in full screen after the keyboard and mouse are given back", async ({ page }) => {
  await app(page, "browser");
  await playFull(page, "native");
  const lock = () => page.evaluate(() => (window as unknown as { __keyLock: unknown[] }).__keyLock.slice(-1)[0]);
  await expect.poll(lock).toBe("all");
  await page.keyboard.down("Control");
  await page.keyboard.down("Alt");
  await page.keyboard.up("Alt");
  await page.keyboard.up("Control");
  await expect.poll(() => locked(page)).toBe(false);
  await expect.poll(lock).toEqual(["Escape"]);
});
