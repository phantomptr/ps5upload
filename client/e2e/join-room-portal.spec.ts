import { expect, test, type Page } from "@playwright/test";
import { colour, GREEN, seen, split, videoBridge } from "./fixtures/android-video";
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
async function join(page: Page, { pad = false, always = false, picture = false } = {}) {
  await page.addInitScript(
    ({ pad, always }) => {
      window.localStorage.setItem("ps5upload.join.name", "Ben");
      window.localStorage.setItem("ps5upload.join.guided", "1");
      if (always) {
        window.localStorage.setItem("ps5upload.rp_prefs.v1", JSON.stringify({ touchControls: "on" }));
        // Chosen with this version: only one an older version saved is dropped.
        window.localStorage.setItem("ps5upload.rp_portal_pad.v1", "1");
      }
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
      if (!picture) return;
      const { header, au } = split();
      ws.send(Buffer.concat([Buffer.from([0]), header]));
      const timer = setInterval(() => ws.send(Buffer.concat([Buffer.from([1]), au])), 50);
      ws.onClose(() => clearInterval(timer));
    });
  });
  await page.goto(`/play?join=${encodeURIComponent(LINK)}`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("join-invite-go").click({ timeout: 30_000 });
  await expect(page.getByTestId("join-player")).toContainText("Player 2", { timeout: 30_000 });
}

const onScreen = (page: Page) => page.getByTestId("rp-touch");
const offer = (page: Page) => page.getByRole("button", { name: "Show the on-screen controller" });

test("the page's PS button goes once the controller's own gets through, and comes back without it (#1358)", async ({ page }) => {
  await join(page, { pad: true });
  const ps = page.getByTestId("join-ps");
  await expect(ps).toBeVisible();
  const press = (down: boolean) =>
    page.evaluate((down) => {
      const b = navigator.getGamepads()[0]!.buttons[16] as { pressed: boolean; value: number };
      b.pressed = down;
      b.value = down ? 1 : 0;
    }, down);
  await press(true);
  await expect(ps).toHaveCount(0);
  await press(false);
  await expect(ps).toHaveCount(0);
  // Another controller, whose PS button nobody has seen here.
  await page.evaluate(() => {
    Object.assign(navigator.getGamepads()[0]!, { id: "Some other pad" });
  });
  await expect(ps).toBeVisible();
});

test.describe("a PlayStation Portal", () => {
  test.use({ userAgent: PORTAL, viewport: { width: 960, height: 540 }, hasTouch: true, isMobile: true });

  // Its web view has no H.264: the device shows the picture itself, behind the page, as it does the
  // app's own Remote Play (remote-play-android-video.spec.ts).
  for (const webCodecs of [true, false]) {
    test(`a friend's game shows its picture, ${webCodecs ? "WebCodecs without H.264" : "no WebCodecs at all"}`, async ({ page }) => {
      await videoBridge(page);
      await page.addInitScript((webCodecs) => {
        const w = window as unknown as Record<string, unknown>;
        if (webCodecs) MediaSource.isTypeSupported = () => false;
        else for (const k of ["VideoDecoder", "EncodedVideoChunk", "MediaSource", "ManagedMediaSource"]) delete w[k];
      }, webCodecs);
      await join(page, { pad: true, picture: true });
      await expect.poll(async () => (await seen(page)).fed.length, { timeout: 15_000 }).toBeGreaterThan(5);
      const s = await seen(page);
      const { header, au } = split();
      expect(s.opened).toEqual(["1280x720@60"]);
      expect(s.fed[0]).toMatchObject({ key: true, bytes: header.length + au.length });
      const box = (await page.getByTestId("watch-canvas").boundingBox())!;
      await expect.poll(() => colour(page, box.x + box.width / 2, box.y + box.height / 2)).toBe(GREEN);
      await expect(page.getByText("The picture could not be played here.")).toHaveCount(0);
    });
  }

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
    // It has a controller: nothing about connecting one. PS stays: the device may keep its own.
    await expect(page.getByTestId("join-pad")).not.toContainText("Connect a controller");
    await expect(page.getByTestId("join-pad-keys")).toHaveCount(0);
    await expect(page.getByTestId("join-ps").first()).toBeAttached();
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
