import { expect, test, type Locator, type Page } from "@playwright/test";

import { routeEngine, seedConsole } from "./fixtures/engine";

// #1200: the person's own keys on Touchpad & keyboard. What the PS5 is sent is read from the
// reports: [buttons, mods, dx16, dy16, wheel, hwheel, keys…].

test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } });

const W = 0x1a;
const C = 0x06;
const CTRL = 1;

async function open(page: Page, stored?: object) {
  await page.addInitScript((v) => v && window.localStorage.setItem("ps5upload.keyLayouts", JSON.stringify(v)), stored);
  await page.addInitScript(() => {
    const t = window as unknown as Record<string, unknown>;
    let n = 0;
    t.__TAURI_INTERNALS__ = {
      invoke: async () => null,
      transformCallback: () => ++n,
      unregisterCallback: () => {},
      convertFileSrc: (p: string) => p,
      metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
      plugins: {},
    };
    t.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
  });
  await seedConsole(page);
  await routeEngine(page, (path) => {
    if (path === "/api/version") return { version: "13.1.39", caps: {} };
    if (path.includes("vinput")) return { mouse: true, keyboard: true, supported: true, enabled: true };
    return {};
  });
  const reports: number[][] = [];
  await page.routeWebSocket(/\/api\/ps5\/vinput\/ws/, (ws) => {
    ws.onMessage((m) => {
      if (typeof m !== "string") return void reports.push([...new Uint8Array(m as Buffer)].slice(1));
      const on = (JSON.parse(m) as { kbm: { on: boolean } }).kbm.on;
      ws.send(JSON.stringify({ kbm: { on, mouse: on, keyboard: on, err: null, reason: null } }));
    });
  });
  await page.goto("/play/keyboard", { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("keyboard-mouse-status")).toHaveCount(0, { timeout: 30_000 });
  await expect(stored ? page.getByTestId("key-layer") : page.getByText("Drag to move.")).toBeVisible({ timeout: 30_000 });
  return reports;
}

const last = (r: number[][]) => [r.at(-1)?.[0], r.at(-1)?.[1], ...(r.at(-1)?.slice(8).filter(Boolean) ?? [])];

test("ready-made keys hold for as long as a finger is on them, several at once", async ({ page }) => {
  const reports = await open(page);
  await expect(page.getByTestId("key-layer")).toHaveCount(0);
  await page.getByTestId("keyboard-mouse-settings").tap();
  await page.getByLabel("Keys on the touchpad").selectOption({ label: "Game keys (WASD)" });
  await page.getByTestId("keyboard-mouse-settings").tap();
  const key = (name: string) => page.getByTestId("key-layer").getByRole("button", { name, exact: true });
  const finger = (name: string, type: string, id: number) =>
    key(name).dispatchEvent(type, { pointerId: id, pointerType: "touch", bubbles: true, isPrimary: id === 1 });
  await finger("W", "pointerdown", 1);
  await expect.poll(() => last(reports)).toEqual([0, 0, W]);
  await finger("MouseLeft", "pointerdown", 2);
  await expect.poll(() => last(reports)).toEqual([1, 0, W]);
  await finger("W", "pointerup", 1);
  await expect.poll(() => last(reports)).toEqual([1, 0]);
  // The page put away with a finger still down: nothing stays held on the PS5.
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect.poll(() => last(reports)).toEqual([0, 0]);
  await page.screenshot({ path: test.info().outputPath("game-up.png") });
  await page.setViewportSize({ width: 844, height: 390 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: test.info().outputPath("game-side.png") });
});

test("a key is made, moved and resized, presses a combination, and goes to a friend as text", async ({ page }) => {
  const reports = await open(page);
  await page.getByTestId("keyboard-mouse-settings").tap();
  await page.getByRole("button", { name: "Make my own" }).tap();
  await page.getByTestId("key-editor-add").tap();
  const key = page.getByTestId("key-editor-key");
  await page.getByLabel("Change to…").selectOption("KeyC");
  await page.getByLabel("Press together with…").selectOption("ControlLeft");
  await expect(key).toHaveText("Ctrl+C");
  const drag = (target: string, dx: number, dy: number) =>
    page.getByTestId(target).evaluate(
      (el, [x, y]) => {
        const r = el.getBoundingClientRect();
        const at = { x: r.left + 4, y: r.top + 4 };
        const fire = (t: string, a: number, b: number) =>
          el.dispatchEvent(new PointerEvent(t, { pointerId: 9, pointerType: "touch", bubbles: true, clientX: a, clientY: b }));
        Element.prototype.setPointerCapture = () => {};
        fire("pointerdown", at.x, at.y);
        for (let i = 1; i <= 5; i++) fire("pointermove", at.x + (x * i) / 5, at.y + (y * i) / 5);
        fire("pointerup", at.x + x, at.y + y);
      },
      [dx, dy] as const,
    );
  const was = (await key.boundingBox())!;
  await drag("key-editor-key", -100, 150);
  const moved = (await key.boundingBox())!;
  expect(Math.round(moved.x - was.x)).toBeLessThan(-80);
  expect(Math.round(moved.y - was.y)).toBeGreaterThan(130);
  await drag("key-editor-corner", 60, 40);
  const sized = (await key.boundingBox())!;
  expect(sized.width - moved.width).toBeGreaterThan(45);
  expect(sized.height - moved.height).toBeGreaterThan(25);
  await page.screenshot({ path: test.info().outputPath("editor.png") });
  // One Undo takes back the whole drag, not a step of it.
  await page.getByRole("button", { name: "Undo" }).tap();
  expect((await key.boundingBox())!.width).toBeCloseTo(moved.width, 0);
  await page.getByTestId("key-editor-save").tap();
  const made = page.getByTestId("key-layer").getByRole("button", { name: "Ctrl + C" });
  await made.dispatchEvent("pointerdown", { pointerId: 1, pointerType: "touch", bubbles: true });
  await expect.poll(() => last(reports)).toEqual([0, CTRL, C]);
  await made.dispatchEvent("pointerup", { pointerId: 1, pointerType: "touch", bubbles: true });
  await expect.poll(() => last(reports)).toEqual([0, 0]);

  // Shared: the copied text, pasted, makes the same layout; other text says it is not one.
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => void ((window as unknown as { copied: string }).copied = t) } });
  });
  await page.getByTestId("keyboard-mouse-settings").tap();
  await page.getByRole("button", { name: "Copy to share" }).tap();
  await expect(page.getByText("Copied. Send it to a friend")).toBeVisible();
  const text = await page.evaluate(() => (window as unknown as { copied: string }).copied);
  await page.getByRole("button", { name: "Delete" }).tap();
  await page.getByRole("button", { name: "Tap again to delete" }).tap();
  await expect(page.getByTestId("key-layer")).toHaveCount(0);
  await page.getByRole("button", { name: "Paste a layout" }).tap();
  const field = page.getByRole("textbox", { name: "Paste the text you were sent" });
  await field.fill("hello");
  await expect(page.getByText("That isn't a layout from PS5Upload.")).toBeVisible();
  await field.fill(`look at this: ${text}`);
  await expect(made).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("settings.png") });
  // Kept for next time.
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(made).toBeVisible({ timeout: 30_000 });
});

test("sideways, the full keyboard's rows stay apart on a short phone", async ({ page }) => {
  await open(page);
  await page.getByTestId("keyboard-mouse-settings").tap();
  await page.getByLabel("Keys on the touchpad").selectOption({ label: "Full keyboard" });
  await page.getByTestId("keyboard-mouse-settings").tap();
  await page.setViewportSize({ width: 740, height: 360 });
  // The 44 px touch floor once made each row taller than its place, so rows ran into each other.
  await expect
    .poll(() =>
      page.getByTestId("key-layer").getByRole("button").evaluateAll((els) => {
        const r = els.map((e) => e.getBoundingClientRect());
        let hits = 0;
        for (let i = 0; i < r.length; i++)
          for (let j = i + 1; j < r.length; j++)
            if (Math.min(r[i].right, r[j].right) - Math.max(r[i].left, r[j].left) > 1 && Math.min(r[i].bottom, r[j].bottom) - Math.max(r[i].top, r[j].top) > 1) hits++;
        return r.length > 40 ? hits : -1;
      }),
    )
    .toBe(0);
});

test("the phone's keyboard, once put away, stays away while the on-screen keys are tapped", async ({ page }) => {
  await open(page);
  await page.getByTestId("keyboard-mouse-settings").tap();
  await page.getByLabel("Keys on the touchpad").selectOption({ label: "Full keyboard" });
  await page.getByTestId("keyboard-mouse-settings").tap();
  const field = page.getByTestId("rp-tp-keyboard-input");
  const focused = () => field.evaluate((el) => el === document.activeElement);
  const key = (name: string) => page.getByTestId("key-layer").getByRole("button", { name, exact: true }).first();
  // The phone's keyboard shows as a shorter visible area and goes as it grows back.
  const visible = (cut: number) =>
    page.evaluate((c) => {
      const vv = window.visualViewport!;
      const full = window.innerHeight;
      Object.defineProperty(vv, "height", { configurable: true, get: () => full - c });
      vv.dispatchEvent(new Event("resize"));
    }, cut);

  // Opened with the button, then put away by the phone (Back): the field lets go too, so the
  // next touch does not bring the phone's keyboard back.
  await page.getByTestId("rp-tp-keyboard").tap();
  await expect.poll(focused).toBe(true);
  await page.waitForTimeout(800);
  await visible(300);
  await visible(0);
  await expect.poll(focused).toBe(false);
  for (const k of ["Q", "W", "E"]) await key(k).tap();
  expect(await focused()).toBe(false);

  // Open last time (closed by a press, so it is remembered): a tap on an on-screen key does not
  // open the phone's keyboard; only a tap on the bare touchpad does.
  await page.getByTestId("rp-tp-keyboard").tap();
  await expect.poll(focused).toBe(true);
  await field.evaluate((el) => (el as HTMLInputElement).blur());
  await expect.poll(focused).toBe(false);
  for (const k of ["A", "S"]) await key(k).tap();
  expect(await focused()).toBe(false);
});

// #1199: another layout with one tap, without the settings.
const one = (id: string, name: string, code: string) => {
  const keys = [{ label: name, press: [code], x: 0, y: 40, w: 40, h: 60 }];
  return { id, name, up: keys, side: keys };
};
const A = one("my-a", "Walk", "KeyW");
const B = one("my-b", "Menus", "KeyC");

test("one layout of their own: it stays as it was, and there is no button to switch", async ({ page }) => {
  await open(page, { mine: [A], chosen: "my-a" });
  await expect(page.getByTestId("key-layer").getByRole("button")).toHaveText(["Walk"]);
  await expect(page.getByTestId("key-layout-switch")).toHaveCount(0);
});

test("the button switches layouts with one tap, lets go of a held key, and sends the PS5 nothing else", async ({ page }) => {
  const reports = await open(page, { mine: [A, B], chosen: "my-a" });
  const layer = page.getByTestId("key-layer").getByRole("button");
  const list = page.getByTestId("key-layout-list");
  // Real fingers: a second one on the button while the first still holds the key.
  const cdp = await page.context().newCDPSession(page);
  const mid = async (l: Locator) => {
    const b = (await l.boundingBox())!;
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  };
  const touch = (type: "touchStart" | "touchEnd", ...touchPoints: Array<{ x: number; y: number; id: number }>) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
  const held = { ...(await mid(layer)), id: 0 };
  await touch("touchStart", held);
  await expect.poll(() => last(reports)).toEqual([0, 0, W]);
  for (const target of [page.getByTestId("key-layout-switch"), list.getByRole("menuitemradio", { name: "Menus" })]) {
    await expect(target).toBeVisible();
    const second = { ...(await mid(target)), id: 1 };
    await touch("touchStart", held, second);
    await touch("touchEnd", second);
  }
  await expect(list).toHaveCount(0);
  await expect(layer).toHaveText(["Menus"]);
  await expect.poll(() => last(reports)).toEqual([0, 0]);
  await touch("touchEnd", held);
  // The new keys work, and all that was sent is the two keys: no click, no movement.
  await layer.tap();
  await expect.poll(() => reports.some((r) => r[8] === C)).toBe(true);
  await expect.poll(() => last(reports)).toEqual([0, 0]);
  expect(reports.filter((r) => r.slice(0, 8).some(Boolean))).toEqual([]);

  // A tap beside the list closes it and goes nowhere.
  const sent = reports.length;
  await page.getByTestId("key-layout-switch").tap();
  await expect(list.getByRole("menuitemradio", { checked: true })).toHaveText("Menus");
  await page.touchscreen.tap(200, 60);
  await expect(list).toHaveCount(0);
  await page.getByTestId("key-layout-switch").tap();
  await expect(list).toBeVisible();
  // The phone's Back closes the list, not the page.
  expect(await page.evaluate(() => (window as unknown as { __ps5uBack: () => boolean }).__ps5uBack())).toBe(true);
  await expect(list).toHaveCount(0);
  await expect(layer).toHaveText(["Menus"]);
  expect(reports.length).toBe(sent);
  // Kept for next time.
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("ps5upload.keyLayouts")!).chosen)).toBe("my-b");
});
