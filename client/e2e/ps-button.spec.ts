import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { routeEngine } from "./fixtures/engine";

// The PS button everywhere (lib/psButton.ts): the stream bar's PS button (tap and hold), the H key,
// and a friend's on-screen controller, where the first-time guide card used to sit right over PS
// (only the menu button under it could be pressed, so the TV's "Who's using this controller?"
// could not be answered).

const PS = 32768;
const CROSS = 1;
const INVITE = "00112233445566778899aabbccddeeff";

async function startStream(page: Page, pads: number[]) {
  await page.addInitScript(() => {
    window.localStorage.setItem("ps5upload.host", "192.168.1.100");
    window.localStorage.setItem(
      "ps5upload.roster.v1",
      JSON.stringify({
        active_id: "p1",
        profiles: [{ id: "p1", name: "Living room", host: "192.168.1.100", wake_regist_key: "00112233", wake_rp_key: "00000000000000000000000000000001" }],
      }),
    );
  });
  await routeEngine(page, (path) => {
    if (path === "/api/version") return { version: "13.0.9", caps: {} };
    if (path === "/api/ps5/status") return { command_count: 1, instance_id: 1, prior_instance: "clean", ps5_kernel: "r229358/releases/13.60", ucred_elevated: true, version: "13.0.9" };
    if (path === "/api/ps5/rp/session") return { host: null };
    return {};
  });
  await page.routeWebSocket(/\/api\/ps5\/rp\/ws/, (ws) => {
    ws.onMessage((m) => {
      const msg = JSON.parse(String(m)) as { host?: string; pad?: { buttons: number } };
      if (msg.host) ws.send(JSON.stringify({ stage: "first_frame" }));
      if (msg.pad) pads.push(msg.pad.buttons);
    });
  });
  await page.goto("/play", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Play", exact: true })).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("rp-start").click();
}

test("the stream bar's PS button: a tap is a short press, holding is a long one; H sends PS too", async ({ page }) => {
  const pads: number[] = [];
  await startStream(page, pads);
  await page.getByTestId("rp-toolbar").hover();
  const ps = page.getByTestId("rp-ps");
  await expect(ps).toBeVisible({ timeout: 15_000 });
  // Its title says what it does and which key it is.
  await expect(ps).toHaveAttribute("title", "PS button. Tap: control center. Hold: home screen. (H)");

  // A quick click: PS goes down, then up again (held at least the shortest press).
  pads.length = 0;
  await ps.click();
  await expect.poll(() => pads.some((b) => (b & PS) !== 0)).toBe(true);
  await expect.poll(() => (pads[pads.length - 1] ?? PS) & PS).toBe(0);

  // Held: down the whole time, let go when the mouse is.
  pads.length = 0;
  const box = (await ps.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await expect.poll(() => pads.some((b) => (b & PS) !== 0)).toBe(true);
  await page.waitForTimeout(1300);
  expect(pads.every((b) => (b & PS) !== 0)).toBe(true);
  await page.mouse.up();
  await expect.poll(() => (pads[pads.length - 1] ?? PS) & PS).toBe(0);

  // The H key on the picture.
  pads.length = 0;
  await page.getByTestId("rp-stage").filter({ visible: true }).focus();
  await page.keyboard.down("KeyH");
  await expect.poll(() => pads.some((b) => (b & PS) !== 0)).toBe(true);
  await page.keyboard.up("KeyH");
  await expect.poll(() => (pads[pads.length - 1] ?? PS) & PS).toBe(0);
});

test.describe("a phone, sideways", () => {
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true });

  test("the ⋯ menu's PS: held while the finger is on it, the menu closes when it is let go", async ({ page }) => {
    const pads: number[] = [];
    await startStream(page, pads);
    await expect(page.getByTestId("rp-stage")).toHaveAttribute("data-full", "immersive", { timeout: 15_000 });
    await page.getByTestId("rp-menu-handle").tap();
    const ps = page.getByTestId("rp-menu-ps");
    await expect(ps).toBeVisible();
    pads.length = 0;
    const b = (await ps.boundingBox())!;
    const at = { pointerType: "touch", pointerId: 5, isPrimary: true, button: 0, clientX: b.x + b.width / 2, clientY: b.y + b.height / 2, bubbles: true };
    await ps.dispatchEvent("pointerdown", at);
    await expect.poll(() => pads.some((x) => (x & PS) !== 0)).toBe(true);
    // Still open and still held while the finger stays.
    await page.waitForTimeout(400);
    await expect(ps).toBeVisible();
    expect((pads[pads.length - 1] ?? 0) & PS).toBe(PS);
    await ps.dispatchEvent("pointerup", at);
    await expect.poll(() => (pads[pads.length - 1] ?? PS) & PS).toBe(0);
    await expect(page.getByTestId("rp-menu")).toHaveCount(0);
  });
});

test.describe("a friend's phone", () => {
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true });

  test("PS and ✕ on the on-screen controller work while the first-time guide shows", async ({ page }) => {
    const html = await readFile(new URL("../../engine/crates/ps5upload-engine/src/join_page.html", import.meta.url), "utf8");
    await page.route("**/join", (route) => route.fulfill({ contentType: "text/html", body: html }));
    await page.route("**/join/lang/*.json", (route) => route.fulfill({ status: 404, body: "" }));
    await page.addInitScript(() => localStorage.setItem("ps5upload.openIn", "browser"));
    const frames: number[] = [];
    await page.routeWebSocket(/\/api\/join\/ws/, (ws) => {
      ws.onMessage((m) => {
        if (typeof m !== "string") {
          const b = Buffer.from(m);
          if (b[0] === 1) frames.push(b.readUInt32LE(5));
          return;
        }
        const ping = (JSON.parse(m) as { ping?: number }).ping;
        if (ping !== undefined) ws.send(JSON.stringify({ pong: ping }));
        if (m.includes("hello")) {
          ws.send(JSON.stringify({ stage: "joined", player: 2, token: "T2", hevc: false }));
          ws.send(JSON.stringify({ status: { player: 2, state: "picking_user", rtt_ms: 12, host: "Ann", block_system: false } }));
        }
      });
    });
    await page.goto(`/join#i=${INVITE}`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("join-name").fill("Cy");
    await page.getByTestId("join-go").tap();
    await expect(page.getByTestId("join-player")).toHaveText("You are Player 2", { timeout: 30_000 });
    const guide = page.getByTestId("join-guide");
    await expect(guide).toBeVisible();
    await expect(guide).toHaveAttribute("data-place", "middle");

    // Nothing covers PS, the menu button or the face buttons: what a finger there touches is them.
    const touch = page.getByTestId("rp-touch");
    for (const name of ["PS", "✕", "○", "Options", "Menu"]) {
      const el = touch.getByLabel(name, { exact: true }).first();
      const b = (await el.boundingBox())!;
      const hit = await page.evaluate(
        ([x, y, label]) => {
          const at = document.elementFromPoint(x, y);
          return !!at?.closest(`[aria-label="${label}"]`);
        },
        [b.x + b.width / 2, b.y + b.height / 2, name] as const,
      );
      expect(hit, `${name} is covered`).toBe(true);
    }

    // PS on the controller reaches the console, and a held one says what holding does.
    frames.length = 0;
    const psKey = touch.getByLabel("PS", { exact: true });
    await psKey.tap();
    await expect.poll(() => frames.some((b) => (b & PS) !== 0)).toBe(true);
    await expect.poll(() => (frames[frames.length - 1] ?? PS) & PS).toBe(0);
    const pb = (await psKey.boundingBox())!;
    const at = { pointerType: "touch", pointerId: 9, isPrimary: true, clientX: pb.x + pb.width / 2, clientY: pb.y + pb.height / 2, bubbles: true };
    await psKey.dispatchEvent("pointerdown", at);
    await expect(page.getByTestId("rp-touch-ps-held")).toBeVisible();
    await psKey.dispatchEvent("pointerup", at);
    await expect(page.getByTestId("rp-touch-ps-held")).toHaveCount(0);

    // The guide's own Press PS.
    frames.length = 0;
    // In sight in the card, not scrolled away under the controller.
    const gp = page.getByTestId("join-guide-ps");
    const gb = (await gp.boundingBox())!;
    const inSight = await page.evaluate(
      ([x, y]) => !!document.elementFromPoint(x, y)?.closest('[data-testid="join-guide-ps"]'),
      [gb.x + gb.width / 2, gb.y + gb.height / 2] as const,
    );
    expect(inSight, "the guide's Press PS is out of sight").toBe(true);
    await gp.tap();
    await expect.poll(() => frames.some((b) => (b & PS) !== 0)).toBe(true);

    // ✕ (the engine holds a first ✕ back until a move: that is its rule, not the page's).
    frames.length = 0;
    await touch.getByLabel("✕", { exact: true }).tap();
    await expect.poll(() => frames.some((b) => (b & CROSS) !== 0)).toBe(true);
  });
});
