import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { colour, GREEN, seen, split, videoBridge } from "./fixtures/android-video";
import { routeEngine, seedConsole } from "./fixtures/engine";

// #1358: the Android app on a device whose WebView has no H.264 (a PlayStation Portal). The device
// decodes the picture itself and shows it behind the page (lib/androidVideo.ts).

const record = (kind: number, payload: Buffer) => Buffer.concat([Buffer.from([kind]), payload]);

async function start(page: Page, o: { webCodecs: boolean; bridge?: boolean; tools?: boolean }) {
  await seedConsole(page, { wake_regist_key: "00112233", wake_rp_key: "00112233445566778899aabbccddeeff" } as never);
  if (o.bridge !== false) await videoBridge(page, o.tools);
  await page.addInitScript((webCodecs) => {
    const w = window as unknown as Record<string, unknown>;
    if (!webCodecs) for (const k of ["VideoDecoder", "EncodedVideoChunk", "MediaSource", "ManagedMediaSource"]) delete w[k];
    else VideoDecoder.isConfigSupported = (config: VideoDecoderConfig) => Promise.resolve({ supported: false, config });
  }, o.webCodecs);
  await routeEngine(page, (path) => {
    if (path === "/api/version") return { version: "14.0.8", caps: {} };
    if (path === "/api/ps5/rp/session") return { host: null };
    return {};
  });
  const { header, au } = split();
  const asked: { codec?: string }[] = [];
  await page.routeWebSocket(/\/api\/ps5\/rp\/ws/, (ws) => {
    let timer: ReturnType<typeof setInterval> | undefined;
    ws.onClose(() => {
      clearInterval(timer);
      void ws.close();
    });
    ws.onMessage((m) => {
      if (typeof m !== "string") return;
      const msg = JSON.parse(m) as { host?: string; codec?: string };
      if (!msg.host || timer) return;
      asked.push(msg);
      ws.send(JSON.stringify({ stage: "first_frame" }));
      ws.send(record(0, header));
      timer = setInterval(() => ws.send(record(1, au)), 50);
    });
  });
  await page.goto("/play", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Play", exact: true })).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("rp-start").click();
  return { asked, header, au };
}

for (const webCodecs of [true, false]) {
  test(`the device's picture shows through the page, ${webCodecs ? "WebCodecs without H.264" : "no WebCodecs at all"}`, async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 1080 });
    const { asked, header, au } = await start(page, { webCodecs });
    await expect.poll(async () => (await seen(page)).fed.length, { timeout: 15_000 }).toBeGreaterThan(5);
    const s = await seen(page);
    expect(asked[0].codec ?? "h264").toBe("h264");
    expect(s.opened).toHaveLength(1);
    // A key frame goes in whole: the parameter sets, then the picture, as they came (Annex B).
    expect(s.fed[0]).toMatchObject({ key: true, bytes: header.length + au.length });
    expect(s.fed[0].head).toMatch(/^0,0,(0,)?1/);

    const stage = page.getByTestId("rp-stage");
    const box = (await stage.boundingBox())!;
    await expect.poll(() => colour(page, box.x + box.width / 2, box.y + box.height / 2)).toBe(GREEN);
    // Beside the player the page is what it was.
    expect(await colour(page, box.x + 5, box.y - 5)).not.toBe(GREEN);

    expect((await seen(page)).black).toBe(false);
    // The page never has the picture, so with an older app it offers no screenshot and no clip of it.
    await expect(page.getByTestId("rp-screenshot")).toHaveCount(0);
    await expect(page.getByTestId("rp-record")).toHaveCount(0);
    // Over the whole window: only the picture and the player's own controls, black around it.
    await page.getByTestId("rp-fullscreen").click();
    await expect(stage).toHaveAttribute("data-full", /.+/);
    for (const [x, y] of [
      [0.5, 0.5],
      [0.1, 0.35],
      [0.9, 0.65],
    ])
      await expect.poll(() => colour(page, 1920 * x, 1080 * y), { message: `${x}, ${y}` }).toBe(GREEN);
    expect((await seen(page)).black).toBe(true);
    if (process.env.RP_SCREENS_SHOTS) await page.screenshot({ path: `${process.env.RP_SCREENS_SHOTS}/android-video-${webCodecs}.png` });
  });
}

test("the app draws with the picture tools and takes the screenshot (#1435)", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await start(page, { webCodecs: true, tools: true });
  await expect.poll(async () => (await seen(page)).fed.length, { timeout: 15_000 }).toBeGreaterThan(5);
  // No tool is on: straight from its decoder.
  expect(await seen(page)).toMatchObject({ plans: [""], opened: { length: 1 } });
  const saved = page.waitForEvent("download");
  await page.getByTestId("rp-screenshot").click();
  const file = await saved;
  expect(file.suggestedFilename()).toMatch(/\.png$/);
  expect(readFileSync((await file.path())!, "utf8")).toBe("a picture");
  expect((await seen(page)).shots).toBe(1);
  await expect(page.getByTestId("rp-record")).toHaveCount(0);

  await page.getByTestId("rp-settings-button").click();
  // Nothing is enlarged there, so nothing that enlarges is offered.
  await expect(page.getByTestId("rp-picture-more")).toBeVisible();
  await expect(page.getByTestId("rp-look-sharpest")).toHaveCount(0);
  await page.getByTestId("rp-picture-more").locator("summary").click();
  await expect(page.getByTestId("rp-picture-enhance").locator("option")).toHaveCount(2);
  await page.getByTestId("rp-picture-enhance").selectOption("sharpen");
  await expect.poll(async () => (await seen(page)).opened.length).toBe(2);
  const { plans, closed } = await seen(page);
  expect(closed).toBe(1);
  expect(JSON.parse(plans[1])).toMatchObject({ sharp: 0.25, crop: false });
});

for (const [saved, shown, sharp] of [
  [{ enhance: "fsr", sharpen: 40 }, "sharpen", true],
  [{ enhance: "smart", sharpen: 40 }, "sharpen", true],
  [{ enhance: "smart", sharpen: 0 }, "off", false],
] as const) {
  test(`Settings shows what ${saved.enhance} with sharpening ${saved.sharpen} comes to on the device's picture (#1435)`, async ({ page }) => {
    await page.addInitScript((picture) => localStorage.setItem("ps5upload.rp_prefs.v1", JSON.stringify({ picture })), saved);
    await page.setViewportSize({ width: 1920, height: 1080 });
    await start(page, { webCodecs: true, tools: true });
    await expect.poll(async () => (await seen(page)).plans.length, { timeout: 15_000 }).toBeGreaterThan(0);
    const plan = (await seen(page)).plans[0];
    expect(plan ? JSON.parse(plan).sharp !== null : false).toBe(sharp);
    await page.getByTestId("rp-settings-button").click();
    await page.getByTestId("rp-picture-more").locator("summary").click();
    await expect(page.getByTestId("rp-picture-enhance")).toHaveValue(shown);
    await expect(page.getByTestId("rp-picture-sharpen")).toHaveCount(sharp ? 1 : 0);
  });
}

test("the page is as it was once the stream ended", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await start(page, { webCodecs: true });
  await expect.poll(async () => (await seen(page)).fed.length, { timeout: 15_000 }).toBeGreaterThan(2);
  await expect(page.locator("[data-rp-see-through]").first()).toBeAttached();
  await page.getByTestId("rp-stop").first().click();
  await expect.poll(async () => (await seen(page)).closed).toBeGreaterThan(0);
  await expect(page.locator("[data-rp-see-through], [data-rp-behind]")).toHaveCount(0);
});

test("without the app's bridge it still says that there is no decoder", async ({ page }) => {
  await start(page, { webCodecs: true, bridge: false });
  await expect(page.getByText(/no H\.264 video decoder/).first()).toBeVisible({ timeout: 15_000 });
});
