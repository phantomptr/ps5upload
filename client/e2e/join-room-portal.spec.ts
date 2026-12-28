import { expect, test, type Page } from "@playwright/test";
import { routeEngine } from "./fixtures/engine";

// A guest in a room on a PlayStation Portal (#1358): its own controls play, so the on-screen
// controller stays away. Where the web view reports no controller the guest had nothing to play
// with: there the hint offers the on-screen one. An ordinary phone shows it by itself, as before.

const LINK = "http://192.168.1.9:19113/join#i=00112233445566778899aabbccddeeff&n=Ann";
const agent = (device: string) =>
  `Mozilla/5.0 (Linux; Android 13; ${device}; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/109.0.5414.123 Safari/537.36`;
const PORTAL = agent("Bengal for arm64 Build/7.3.0-20261002.r1-rel");
const PHONE = agent("Pixel 9 Build/BP2A.250605.031");

/** In a friend's game, full screen as a touch screen held sideways opens it. */
async function join(page: Page, { pad = false, always = false } = {}) {
  await page.addInitScript(
    ({ pad, always }) => {
      window.localStorage.setItem("ps5upload.join.name", "Ben");
      window.localStorage.setItem("ps5upload.join.guided", "1");
      if (always) window.localStorage.setItem("ps5upload.rp_prefs.v1", JSON.stringify({ touchControls: "on" }));
      const own = {
        id: "Wireless Controller (Vendor: 054c Product: 0ce6)",
        index: 0,
        connected: true,
        mapping: "standard",
        timestamp: 1,
        axes: [0, 0, 0, 0],
        buttons: Array.from({ length: 18 }, () => ({ pressed: false, touched: false, value: 0 })),
      };
      navigator.getGamepads = () => (pad ? [own] : []) as unknown as (Gamepad | null)[];
    },
    { pad, always },
  );
  await routeEngine(page, (path) => {
    if (path === "/api/version") return { version: "14.0.13", caps: {} };
    if (path === "/api/ps5/rp/session") return { host: null };
    return {};
  });
  await page.routeWebSocket(/\/api\/join\/relay/, (ws) => {
    ws.onMessage((m) => {
      if (typeof m !== "string") return;
      const v = JSON.parse(m) as { hello?: unknown; ping?: number };
      if (v.ping !== undefined) return void ws.send(JSON.stringify({ pong: v.ping }));
      if (!v.hello) return;
      ws.send(JSON.stringify({ stage: "joined", player: 2, token: "APP", hevc: false }));
      ws.send(JSON.stringify({ status: { player: 2, state: "playing", rtt_ms: 12, host: "Ann" } }));
    });
  });
  await page.goto(`/play?join=${encodeURIComponent(LINK)}`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("join-invite-go").click({ timeout: 30_000 });
  await expect(page.getByTestId("join-player")).toContainText("Player 2", { timeout: 30_000 });
}

const onScreen = (page: Page) => page.getByTestId("rp-touch");
const offer = (page: Page) => page.getByRole("button", { name: "Show the on-screen controller" });

test.describe("a PlayStation Portal", () => {
  test.use({ userAgent: PORTAL, viewport: { width: 960, height: 540 }, hasTouch: true, isMobile: true });

  test("its controls are reported: no on-screen controller, and none offered", async ({ page }) => {
    await join(page, { pad: true });
    await expect(page.getByTestId("join-pad")).toContainText("Your controller is ready");
    await expect(onScreen(page)).toHaveCount(0);
    await expect(offer(page)).toHaveCount(0);
  });

  test("none is reported: a button shows the on-screen controller", async ({ page }) => {
    await join(page);
    await expect(offer(page)).toBeVisible();
    await expect(onScreen(page)).toHaveCount(0);
    // It stays while the other buttons are hidden: there is nothing else to press.
    await expect(page.getByTestId("join-show-controls")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("join-pad")).toHaveCSS("opacity", "1");
    expect((await offer(page).boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await offer(page).tap();
    await expect(onScreen(page)).toBeVisible();
    await expect(offer(page)).toHaveCount(0);
  });

  test("out of full screen the button goes back to it, where the controller is", async ({ page }) => {
    await join(page);
    const stage = page.getByTestId("join-stage-view");
    await expect(stage).toHaveClass(/fixed/, { timeout: 10_000 });
    await page.getByTestId("join-show-controls").tap();
    await page.getByTestId("join-full").tap();
    await expect(stage).not.toHaveClass(/fixed/);
    await offer(page).tap();
    await expect(stage).toHaveClass(/fixed/);
    await expect(onScreen(page)).toBeVisible();
  });

  test("set to Always in Play: no need to ask", async ({ page }) => {
    await join(page, { always: true });
    await expect(onScreen(page)).toBeVisible();
    await expect(offer(page)).toHaveCount(0);
  });
});

test.describe("an ordinary phone", () => {
  test.use({ userAgent: PHONE, viewport: { width: 915, height: 412 }, hasTouch: true, isMobile: true });

  test("shows the on-screen controller by itself", async ({ page }) => {
    await join(page);
    await expect(onScreen(page)).toBeVisible();
    await expect(offer(page)).toHaveCount(0);
  });

  test("a controller connected: it stays away, and is not offered", async ({ page }) => {
    await join(page, { pad: true });
    await expect(page.getByTestId("join-pad")).toContainText("Your controller is ready");
    await expect(onScreen(page)).toHaveCount(0);
    await expect(offer(page)).toHaveCount(0);
  });
});
