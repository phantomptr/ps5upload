import { expect, test, type Page } from "@playwright/test";
import { routeEngine, seedConsole } from "./fixtures/engine";

// A phone with a controller attached to it (#1267): Settings › Screen as the touchpad makes the
// screen the controller's touchpad in full screen while the on-screen controller is hidden.

type Pad = { buttons: number; touch?: [number, number] | null };

async function playWith(page: Page, screenTouchpad: "whole" | "halves") {
  await page.addInitScript((mode) => {
    window.localStorage.setItem("ps5upload.rp_prefs.v1", JSON.stringify({ touchControls: "off", screenTouchpad: mode }));
  }, screenTouchpad);
  await seedConsole(page);
  await routeEngine(page, (path) => {
    if (path === "/api/version") return { version: "8.11.0", caps: {} };
    if (path === "/api/ps5/rp/session") return { host: null };
    return {};
  });
  const pads: Pad[] = [];
  await page.routeWebSocket(/\/api\/ps5\/rp\/ws/, (ws) => {
    ws.onMessage((m) => {
      if (typeof m !== "string") return;
      const msg = JSON.parse(m) as Record<string, unknown>;
      if ("host" in msg) ws.send(JSON.stringify({ stage: "first_frame" }));
      if (msg.pad) pads.push(msg.pad as Pad);
    });
  });
  await page.goto("/play", { waitUntil: "domcontentloaded" });
  await page.getByTestId("rp-start").click();
  await expect(page.getByTestId("rp-screen-touchpad")).toBeVisible({ timeout: 30_000 });
  return pads;
}

/** One finger: down at (x0, y), moved to (x1, y), up. */
async function swipe(page: Page, x0: number, x1: number, y: number) {
  const el = page.getByTestId("rp-screen-touchpad");
  const ev = (type: string, x: number) =>
    el.dispatchEvent(type, { pointerId: 7, pointerType: "touch", isPrimary: true, clientX: x, clientY: y, bubbles: true });
  await ev("pointerdown", x0);
  await ev("pointermove", (x0 + x1) / 2);
  await ev("pointermove", x1);
  await ev("pointerup", x1);
}

test.describe("phone sideways", () => {
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true });

  test("the whole screen is the touchpad: a tap presses it, a swipe moves the finger", async ({ page }) => {
    const pads = await playWith(page, "whole");
    await expect(page.getByTestId("rp-touch")).toHaveCount(0);
    await swipe(page, 100, 700, 195);
    await expect.poll(() => pads.filter((p) => p.touch).length).toBeGreaterThanOrEqual(2);
    const touched = pads.filter((p) => p.touch).map((p) => p.touch![0]);
    // Left part of the screen is the left of the pad, and the finger went right.
    expect(touched[0]).toBeLessThan(400);
    expect(touched[touched.length - 1]).toBeGreaterThan(1400);
    // A swipe never presses the touchpad (PadButton.TOUCHPAD), not even as the finger lands.
    expect(pads.filter((p) => p.buttons)).toEqual([]);
    const last = pads[pads.length - 1];
    expect(last.touch ?? null).toBeNull();
    expect(last.buttons).toBe(0);
  });

  test("each half is the whole touchpad", async ({ page }) => {
    const pads = await playWith(page, "halves");
    await swipe(page, 430, 820, 195);
    await expect.poll(() => pads.filter((p) => p.touch).length).toBeGreaterThanOrEqual(2);
    const touched = pads.filter((p) => p.touch).map((p) => p.touch![0]);
    // Just right of the middle is the left edge of the pad; near the right edge is its right edge.
    expect(touched[0]).toBeLessThan(200);
    expect(touched[touched.length - 1]).toBeGreaterThan(1700);
  });
});
