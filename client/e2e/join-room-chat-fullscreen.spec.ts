import { expect, test } from "@playwright/test";
import { routeEngine } from "./fixtures/engine";

/*
 * Play Rooms chat for a guest in the app's own Join a friend screen, with the game full screen.
 * Full screen, the picture's box covers the whole app (z-[200]). The responsibility notice that
 * comes before the first chat line used to be drawn outside that box, so it opened hidden behind
 * the game: a quick message did nothing and a typed line never went out (an Android phone joining
 * a Mac's room). The notice must show over the game, and the line must reach the engine after it.
 */

const INVITE = "00112233445566778899aabbccddeeff";
const LINK = `http://192.168.1.9:19113/join#i=${INVITE}&n=Ann`;

test.use({ viewport: { width: 915, height: 412 }, hasTouch: true, isMobile: true });

test("full screen, the notice shows over the game and the quick message goes out", async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem("ps5upload.join.name", "Ben");
    window.localStorage.setItem("ps5upload.join.guided", "1");
  });
  await routeEngine(page, (path) => {
    if (path === "/api/version") return { version: "13.1.6", caps: {} };
    if (path === "/api/ps5/rp/session") return { host: null };
    return {};
  });
  const sent: Array<Record<string, unknown>> = [];
  await page.routeWebSocket(/\/api\/join\/relay/, (ws) => {
    ws.onMessage((m) => {
      if (typeof m !== "string") return;
      const v = JSON.parse(m) as Record<string, unknown> & { hello?: unknown; ping?: number };
      if (v.ping !== undefined) return void ws.send(JSON.stringify({ pong: v.ping }));
      if (!v.hello) return void sent.push(v);
      ws.send(JSON.stringify({ stage: "joined", player: 2, token: "APP", hevc: false }));
      ws.send(JSON.stringify({ status: { player: 2, state: "playing", rtt_ms: 12, host: "Ann" } }));
      ws.send(JSON.stringify({ comms: { notice: 1, accepted: false, chat: "on", voice: "off", caps: ["chat", "voice"] } }));
    });
  });
  await page.goto(`/play?join=${encodeURIComponent(LINK)}`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("join-invite-go").click({ timeout: 30_000 });
  await expect(page.getByTestId("join-player")).toContainText("Player 2", { timeout: 30_000 });

  // A phone opens the game full screen: the picture's box covers the app.
  await expect(page.getByTestId("join-stage-view")).toHaveClass(/fixed/, { timeout: 10_000 });

  await page.getByTestId("room-strip-chat").click({ timeout: 10_000 });
  await expect(page.getByTestId("room-drawer")).toBeVisible({ timeout: 10_000 });
  await page.getByTestId("room-chat-quick-1").click({ timeout: 10_000 });
  // The notice is on top (a click on a covered button fails), and accepting sends the line.
  const accept = page.getByTestId("room-notice-accept");
  await expect(accept).toBeVisible({ timeout: 10_000 });
  await accept.click({ timeout: 10_000 });
  await expect.poll(() => sent.some((m) => "notice" in m), { timeout: 10_000, message: () => JSON.stringify(sent) }).toBe(true);
  await expect
    .poll(() => sent.some((m) => JSON.stringify(m).includes('"quick":1')), { timeout: 10_000, message: () => JSON.stringify(sent) })
    .toBe(true);
});
