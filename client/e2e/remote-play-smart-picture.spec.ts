import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test, type Browser, type Page, type WebSocketRoute } from "@playwright/test";
import { routeEngine } from "./fixtures/engine";

// The picture tools on a stream that plays: Smart upscaling draws the canvas at the screen's size,
// and Compare shows the picture as it came beside it. The stream is made here: one real 1080p H.264
// picture (grey, a marker in each corner), sent as often as the test wants.

const stream = new Uint8Array(readFileSync(fileURLToPath(new URL("./fixtures/remote-play/h264_1920x1080.h264", import.meta.url))));
/** Where the picture starts after its parameter sets. */
const slice = (() => {
  for (let i = 0; i + 3 < stream.length; i++)
    if (!stream[i] && !stream[i + 1] && stream[i + 2] === 1 && (stream[i + 3] & 0x1f) <= 5) return i > 0 && !stream[i - 1] ? i - 1 : i;
  throw new Error("no picture in the fixture");
})();
const record = (kind: number, payload: Uint8Array) => Buffer.concat([Buffer.from([kind]), payload]);

async function open(browser: Browser, o: { width: number; height: number; dpr: number; picture: Record<string, unknown> }) {
  const ctx = await browser.newContext({ viewport: { width: o.width, height: o.height }, deviceScaleFactor: o.dpr });
  const page = await ctx.newPage();
  await page.addInitScript((picture) => {
    localStorage.setItem("ps5upload.host", "192.168.1.100");
    localStorage.setItem(
      "ps5upload.roster.v1",
      JSON.stringify({
        active_id: "p1",
        profiles: [
          {
            id: "p1",
            name: "Living room",
            host: "192.168.1.100",
            wake_regist_key: "00112233",
            wake_rp_key: "00112233445566778899aabbccddeeff",
          },
        ],
      }),
    );
    localStorage.setItem("ps5upload.rp_prefs.v1", JSON.stringify({ codec: "h264", picture }));
  }, o.picture);
  await routeEngine(page, (path) => {
    let body: unknown = {};
    if (path === "/api/version") body = { version: "9.2.0", caps: {} };
    if (path === "/api/ps5/rp/session") body = { host: null };
    return body;
  });
  let socket: WebSocketRoute | null = null;
  await page.routeWebSocket(/\/api\/ps5\/rp\/ws/, (ws) => {
    ws.onMessage((m) => {
      if (typeof m !== "string" || !(JSON.parse(m) as { host?: string }).host) return;
      socket = ws;
      ws.send(JSON.stringify({ stage: "first_frame" }));
      ws.send(record(0, stream.slice(0, slice)));
      for (let i = 0; i < 6; i++) ws.send(record(1, stream.slice(slice)));
    });
  });
  const send = async (n: number) => {
    for (let i = 0; i < n; i++) {
      socket?.send(record(1, stream.slice(slice)));
      await page.waitForTimeout(34);
    }
  };
  await page.goto("/play", { waitUntil: "domcontentloaded" });
  return { page, send, close: () => ctx.close() };
}

const canvasOf = (page: Page) => page.getByTestId("rp-stage").filter({ visible: true }).getByTestId("rp-canvas");

/** The canvas's colours at parts of its width and height (drawn with WebGL: through a 2D copy). */
const colours = (page: Page, at: Array<[number, number]>) =>
  canvasOf(page).evaluate((c: HTMLCanvasElement, at) => {
    const t = document.createElement("canvas");
    t.width = c.width;
    t.height = c.height;
    const g = t.getContext("2d")!;
    g.drawImage(c, 0, 0);
    return at.map(([x, y]) => Array.from(g.getImageData(Math.round(x * (c.width - 1)), Math.round(y * (c.height - 1)), 1, 1).data.slice(0, 3)));
  }, at);

test("Smart upscaling draws the picture at the screen's own size, whole and the right way up", async ({ browser }) => {
  const { page, send, close } = await open(browser, { width: 1920, height: 1080, dpr: 2, picture: { enhance: "smart", deband: true } });
  try {
    await page.getByTestId("rp-start").click();
    const size = () => canvasOf(page).evaluate((c: HTMLCanvasElement) => ({ w: c.width, h: c.height, box: c.getBoundingClientRect().width * devicePixelRatio }));
    await expect
      .poll(async () => {
        await send(1);
        const s = await size();
        return s.w > 1920 && Math.abs(s.w - s.box) <= 2;
      }, { timeout: 30_000 })
      .toBe(true);
    const s = await size();
    expect(Math.abs(s.w / s.h - 16 / 9)).toBeLessThan(0.01);
    // Top-left red, top-right green, bottom-left blue, bottom-right white: as the PS5 sent it.
    const [tl, tr, bl, br] = await colours(page, [[0.02, 0.02], [0.98, 0.02], [0.02, 0.98], [0.98, 0.98]]);
    expect(tl[0]).toBeGreaterThan(180);
    expect(tl[1]).toBeLessThan(80);
    expect(tr[1]).toBeGreaterThan(180);
    expect(bl[2]).toBeGreaterThan(180);
    expect(Math.min(...br)).toBeGreaterThan(200);
  } finally {
    await close();
  }
});

test("Compare shows the picture as it came left of a line that can be moved, and is not saved", async ({ browser }) => {
  const { page, send, close } = await open(browser, { width: 1600, height: 1000, dpr: 1, picture: { brightness: 40 } });
  try {
    await page.getByTestId("rp-start").click();
    await expect.poll(async () => (await colours(page, [[0.5, 0.5]]))[0][0], { timeout: 30_000 }).toBeGreaterThan(130);
    await page.getByTestId("rp-stage").filter({ visible: true }).hover();
    await page.getByTestId("rp-settings-button").first().click();
    await page.getByRole("switch", { name: "Compare" }).click();
    await page.getByTestId("rp-settings-close").click();
    // The fixture's grey is 64: so on the left, brighter on the right.
    const sides = async (at: number[]) => {
      await send(2);
      return (await colours(page, at.map((x) => [x, 0.5] as [number, number]))).map((c) => (c[0] < 90 ? "came" : c[0] > 130 ? "tools" : "?"));
    };
    await expect.poll(() => sides([0.3, 0.7])).toEqual(["came", "tools"]);
    await page.getByTestId("rp-compare-line").fill("80");
    await expect.poll(() => sides([0.3, 0.7, 0.9])).toEqual(["came", "came", "tools"]);
    expect(await page.evaluate(() => localStorage.getItem("ps5upload.rp_prefs.v1"))).not.toContain("compare");
    await page.getByTestId("rp-compare-close").click();
    await expect.poll(() => sides([0.3, 0.7])).toEqual(["tools", "tools"]);
  } finally {
    await close();
  }
});
