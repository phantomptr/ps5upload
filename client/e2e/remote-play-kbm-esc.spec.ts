import { expect, test, type Page } from "@playwright/test";
import { routeEngine } from "./fixtures/engine";

// Esc in full screen with the keyboard and mouse captured (#1414): a quick Esc is the game's, and
// full screen and the capture stay; holding it leaves. The Windows app fills the screen with its
// window, where a web view ends the pointer lock on Esc by itself. Headless Chromium never does
// that, so the page here gets a web view that behaves as headed Chromium was measured to with real
// key presses: the lock ends and the page sees neither the keydown nor the keyup.

type WebView = "browser" | "takes_esc" | "takes_first_down" | "ends_lock_after_keydown" | "app_keeps_esc";

interface Engine {
  pads: number[];
  reports: number[][];
}

async function app(page: Page, view: WebView): Promise<Engine> {
  const engine: Engine = { pads: [], reports: [] };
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
    const seen = { windowFull: false, keepEsc: false, locks: 0, warps: 0 };
    w.__seen = seen;
    let id = 0;
    w.__TAURI_INTERNALS__ = {
      invoke: async (cmd: string, args: Record<string, unknown>) => {
        if (cmd === "plugin:window|set_fullscreen") seen.windowFull = !!args.value;
        if (cmd === "capture_guard_set") seen.keepEsc = !!args.on && !!args.keepEsc;
        if (cmd === "plugin:window|set_cursor_position") seen.warps++;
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
        if (eaten && view === "takes_esc") return swallow(e);
        if (!document.pointerLockElement) return;
        document.exitPointerLock();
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
  if (mode !== "controller") {
    await page.getByTestId("rp-toolbar").hover();
    await page.getByTestId("rp-settings-button").click();
    await page.getByTestId("rp-settings-tab-controls").click();
    await page.getByTestId(`rp-kbm-mode-${mode}`).click();
    await page.getByTestId("rp-settings-close").click();
  }
  await page.getByTestId("rp-toolbar").hover();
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
const locked = (page: Page) => page.evaluate(() => !!document.pointerLockElement);
const seen = (page: Page) =>
  page.evaluate(() => (window as unknown as { __seen: { windowFull: boolean; keepEsc: boolean; locks: number; warps: number } }).__seen);
const keysOf = (r: number[]) => r.slice(8).filter((k) => k !== 0);
/** Times this HID key went down on the PS5's keyboard. */
const presses = (e: Engine, key: number) =>
  e.reports.filter((r, i) => keysOf(r).includes(key) && !(i > 0 && keysOf(e.reports[i - 1]).includes(key))).length;
const ESC = 0x29;
const KEY_W = 0x1a;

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
