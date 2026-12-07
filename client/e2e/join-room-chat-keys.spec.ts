import { expect, test } from "@playwright/test";
import { routeEngine } from "./fixtures/engine";

/*
 * Play Rooms on a computer: the first time in a room, a tip says how to chat and talk; Enter opens
 * the chat bar over the game, Enter sends the typed line (after the responsibility notice), Esc
 * closes the bar, and the keys typed there never reach the game.
 */

const INVITE = "00112233445566778899aabbccddeeff";
const LINK = `http://192.168.1.9:19113/join#i=${INVITE}&n=Ann`;

test("Enter opens the chat bar, Enter sends, Esc closes; the tip shows once", async ({ page }) => {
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
      ws.send(JSON.stringify({ comms: { notice: 1, accepted: false, chat: "on", voice: "open", caps: ["chat", "voice"] } }));
    });
  });
  await page.goto(`/play?join=${encodeURIComponent(LINK)}`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("join-invite-go").click({ timeout: 30_000 });
  await expect(page.getByTestId("join-player")).toContainText("Player 2", { timeout: 30_000 });

  // The first time in a room: how to chat and talk here, once.
  const tip = page.getByTestId("room-tip");
  await expect(tip).toBeVisible({ timeout: 10_000 });
  await expect(tip).toContainText("Enter");
  await page.getByTestId("room-tip-ok").click();
  await expect(tip).toBeHidden();
  expect(await page.evaluate(() => window.localStorage.getItem("ps5upload.room.tipSeen"))).toBe("1");

  // Enter: the chat bar, with the focus in it.
  await page.locator("body").focus();
  await page.keyboard.press("Enter");
  const bar = page.getByTestId("room-chat-bar");
  await expect(bar).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId("room-chat-bar-input")).toBeFocused();
  // Esc closes it.
  await page.keyboard.press("Escape");
  await expect(bar).toBeHidden();

  await page.keyboard.press("Enter");
  await page.keyboard.type("hello there");
  await page.keyboard.press("Enter");
  const accept = page.getByTestId("room-notice-accept");
  await expect(accept).toBeVisible({ timeout: 10_000 });
  await accept.click();
  await expect
    .poll(() => sent.some((m) => JSON.stringify(m).includes('"text":"hello there"')), { timeout: 10_000, message: () => JSON.stringify(sent) })
    .toBe(true);
  await expect(bar).toBeHidden();
  // Nothing typed there went to the game as a controller.
  expect(sent.filter((m) => "chat" in m).length).toBe(1);
});
