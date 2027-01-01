import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { devices, expect, test, type Page } from "@playwright/test";
import { HDR_JXR } from "../src/lib/jxrFixtures";
import { seedConsole } from "./fixtures/engine";

// Screenshots and clips seen, and in the phone apps shared, without downloading them first. Runs
// under the apps' Content-Security-Policy too (project app-csp): the decoder's worker, the picture's
// blob: address and a clip from the engine's own address are each something it can refuse.

const SHOT = "/user/av_contents/photo/1/20261228_101010.jxr";
const BROKEN = "/user/av_contents/photo/1/20261228_090909.jxr";
const CLIP = "/user/av_contents/video/1/20261228_111111.webm";
/** The phone apps' engine is at another address than the page. Never a real engine's port. */
const PHONE_ENGINE = "http://127.0.0.1:29555";
const clip = readFileSync(fileURLToPath(new URL("./fixtures/clip.webm", import.meta.url)));
const status = { command_count: 1, instance_id: 1, prior_instance: "clean", ps5_kernel: "releases/12.40", ucred_elevated: true, version: "14.0.14" };
const items = (...paths: string[]) => ({ items: paths.map((path, i) => ({ path, size: 1000, mtime: 1_798_000_000 - i })) });

/** The engine's answers. Every capture asked for is kept in `asked`. */
async function engine(page: Page, asked: string[]) {
  await page.route(
    (u) => u.pathname.startsWith("/api/"),
    async (route) => {
      const url = new URL(route.request().url());
      const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
      if (url.pathname === "/api/ps5/fs/get") {
        // As the engine does (lib.rs browser_request_allows): a request from another site says from
        // which, or is refused. Without it a clip played here and in no phone app.
        if (url.origin === PHONE_ENGINE && !(await route.request().allHeaders()).origin) {
          return route.fulfill({ status: 403, headers, contentType: "application/json", body: "{}" });
        }
        const path = url.searchParams.get("path") ?? "";
        asked.push(`${path} inline=${url.searchParams.get("inline")}`);
        if (path === CLIP) return route.fulfill({ headers, contentType: "video/webm", body: clip });
        const jxr = Buffer.from(HDR_JXR, "base64");
        return route.fulfill({ headers, contentType: "image/jxr", body: path === BROKEN ? jxr.subarray(0, 200) : jxr });
      }
      const body: Record<string, unknown> = {
        "/api/version": { version: "14.0.14", caps: {} },
        "/api/ps5/status": status,
        "/api/jobs": [],
        "/api/ps5/screenshots/list": items(SHOT, BROKEN),
        "/api/ps5/videos/list": items(CLIP),
      };
      await route.fulfill({ headers, contentType: "application/json", body: JSON.stringify(body[url.pathname] ?? {}) });
    },
  );
}

/** The phone app's commands. `calls` in the page gets each one with what it was given. */
async function phoneApp(page: Page, list = items(SHOT, BROKEN)) {
  await page.addInitScript(
    ([url, shots, clips]) => {
      const w = window as unknown as Record<string, unknown>;
      let id = 0;
      const calls: unknown[] = [];
      w.__calls = calls;
      w.__TAURI_INTERNALS__ = {
        invoke: async (cmd: string, args: Record<string, unknown> | Uint8Array, o?: { headers?: Record<string, string> }) => {
          if (/^share_|^transfer_download/.test(cmd)) {
            calls.push([cmd, args instanceof Uint8Array ? { name: o?.headers?.["x-name"], head: [...args.slice(0, 3)] } : args]);
          }
          if (cmd === "engine_url_get") return url;
          if (cmd === "payload_check") return { ok: true, reachable: true, engine: true, status: { version: "14.0.14", ucred_elevated: true, instance_id: 1 } };
          if (cmd === "screenshots_list") return shots;
          if (cmd === "videos_list") return clips;
          if (cmd === "share_sheet_put") return "/cache/share/1/shot.jpg";
          if (cmd === "share_sheet_dir") return "/cache/share/2";
          if (cmd === "transfer_download") return { job_id: "job-1" };
          if (cmd === "job_cancel") w.__job = "stopped";
          if (cmd === "job_status") {
            if (w.__job === "done") return { status: "done", bytes_sent: 1000, total_bytes: 1000 };
            if (w.__job === "stopped") return { status: "failed", error: "cancelled", error_reason: "cancelled" };
            return { status: "running", bytes_sent: 250, total_bytes: 1000 };
          }
          if (cmd === "port_check") return { open: true, error: null };
          return null;
        },
        transformCallback: () => ++id,
        unregisterCallback: () => {},
        convertFileSrc: (p: string) => p,
        metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
        plugins: {},
      };
      w.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
    },
    [PHONE_ENGINE, list, items(CLIP)] as const,
  );
}

async function open(page: Page, path: string): Promise<string[]> {
  const asked: string[] = [];
  await seedConsole(page);
  await engine(page, asked);
  await page.goto(path, { waitUntil: "domcontentloaded" });
  return asked;
}

const dialog = (page: Page) => page.getByRole("dialog").filter({ visible: true });

/** The preview shows the decoded picture: its right end, first row of colours, is bright. */
async function seesTheScreenshot(page: Page) {
  const img = dialog(page).locator("img");
  await expect(img).toBeVisible({ timeout: 30_000 });
  const bright = await img.evaluate(async (el: HTMLImageElement) => {
    await el.decode();
    const c = document.createElement("canvas");
    c.width = el.naturalWidth;
    c.height = el.naturalHeight;
    const ctx = c.getContext("2d");
    ctx?.drawImage(el, 0, 0);
    return [c.width, c.height, (ctx?.getImageData(15, 1, 1, 1).data[1] ?? 0) > 200, (ctx?.getImageData(0, 1, 1, 1).data[1] ?? 255) < 40];
  });
  expect(bright).toEqual([16, 16, true, true]);
}

async function seesTheClip(page: Page) {
  const video = dialog(page).locator("video");
  await expect(video).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.videoWidth)).toBe(64);
}

test("a browser shows a screenshot and plays a clip", async ({ page }) => {
  const asked = await open(page, "/captures");
  await page.getByTestId("screenshot-preview").first().click({ timeout: 30_000 });
  await seesTheScreenshot(page);
  // No share sheet over plain http, so no button for it.
  await expect(page.getByRole("button", { name: "Share", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);

  await page.goto("/captures?tab=videos", { waitUntil: "domcontentloaded" });
  await page.getByTestId("clip-preview").click({ timeout: 30_000 });
  await seesTheClip(page);
  expect(new Set(asked)).toEqual(new Set([`${SHOT} inline=1`, `${CLIP} inline=1`]));
});

/** A long list whose previews the engine has, but for one that is damaged and one that is not there. */
async function manyShots(page: Page) {
  const shots = Array.from({ length: 60 }, (_, i) => `/user/av_contents/photo/1/shot${i}.jxr`);
  const list = items(...shots);
  const at = (i: number) => shots[i];
  const asked: string[] = [];
  const full: string[] = [];
  const headers = { "access-control-allow-origin": "*" };
  const now = { running: 0, most: 0 };
  await page.route(
    (u) => u.pathname === "/api/ps5/captures/thumb",
    async (route) => {
      const q = new URL(route.request().url()).searchParams;
      const path = q.get("path") ?? "";
      // The clip of the other tab.
      if (path === CLIP) return route.fulfill({ status: 204, headers });
      expect([q.get("size"), Number(q.get("mtime"))]).toEqual(["1000", 1_798_000_000 - shots.indexOf(path)]);
      asked.push(path);
      now.most = Math.max(now.most, ++now.running);
      await new Promise((r) => setTimeout(r, 30));
      now.running--;
      const jxr = Buffer.from(HDR_JXR, "base64");
      if (path === at(2)) return route.fulfill({ status: 204, headers });
      await route.fulfill({ headers, contentType: "image/jxr", body: path === at(1) ? jxr.subarray(0, 200) : jxr });
    },
  );
  await page.route((u) => u.pathname === "/api/ps5/screenshots/list", (r) => r.fulfill({ headers, json: list }));
  await page.route(
    (u) => u.pathname === "/api/ps5/fs/get",
    (r) => (full.push(r.request().url()), r.fulfill({ status: 404, headers, json: {} })),
  );
  return { list, asked, full, now };
}

async function seesPreviews(page: Page, most: number, { asked, full, now }: Awaited<ReturnType<typeof manyShots>>) {
  const box = (i: number) => page.getByTestId("capture-thumb").nth(i);
  await expect(box(0).locator("img")).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => box(0).locator("img").evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(16);
  await box(3).scrollIntoViewIfNeeded();
  await expect(box(3).locator("img")).toBeVisible({ timeout: 30_000 });
  // Damaged, and not there: the plain icon.
  for (const i of [1, 2]) await expect(box(i).locator("svg")).toBeVisible();
  const last = "/user/av_contents/photo/1/shot59.jxr";
  expect(asked).not.toContain(last);
  await box(59).scrollIntoViewIfNeeded();
  await expect(box(59).locator("img")).toBeVisible({ timeout: 30_000 });
  // Rows never in view were not asked for, none was asked for twice, and no full-size file was.
  expect(asked.length).toBeLessThan(60);
  await box(0).scrollIntoViewIfNeeded();
  await expect(box(0).locator("img")).toBeVisible();
  expect(asked.filter((p) => p.endsWith("/shot0.jxr"))).toHaveLength(1);
  expect(full).toEqual([]);
  expect(now.most).toBeLessThanOrEqual(most);
}

test("the list shows small previews of the rows on screen", async ({ page }) => {
  await seedConsole(page);
  await engine(page, []);
  const seen = await manyShots(page);
  await page.goto("/captures", { waitUntil: "domcontentloaded" });
  await seesPreviews(page, 2, seen);
  // Back from the other tab, the previews are there again.
  await page.getByRole("tab", { name: "Video clips" }).click();
  await expect(page.getByTestId("clip-preview")).toBeVisible();
  await page.getByRole("tab", { name: "Screenshots" }).click();
  await expect(page.getByTestId("capture-thumb").first().locator("img")).toBeVisible();
});

test("a damaged screenshot says so", async ({ page }) => {
  await open(page, "/captures");
  await page.getByTestId("screenshot-preview").nth(1).click({ timeout: 30_000 });
  await expect(dialog(page)).toContainText("couldn't be decoded", { timeout: 30_000 });
});

test.describe("in a phone app", () => {
  const { userAgent, viewport, isMobile, hasTouch } = devices["Pixel 7"];
  test.use({ userAgent, viewport, isMobile, hasTouch });
  const calls = (page: Page) => page.evaluate(() => (window as unknown as { __calls: [string, unknown][] }).__calls);

  test("the list shows small previews, one at a time", async ({ page }) => {
    await seedConsole(page);
    await engine(page, []);
    const seen = await manyShots(page);
    await phoneApp(page, seen.list);
    await page.goto("/captures", { waitUntil: "domcontentloaded" });
    await seesPreviews(page, 1, seen);
  });

  test("a screenshot is seen and shared as a JPEG", async ({ page }) => {
    await phoneApp(page);
    await open(page, "/captures");
    await page.getByTestId("screenshot-preview").first().click({ timeout: 30_000 });
    await seesTheScreenshot(page);
    await dialog(page).getByRole("button", { name: "Share", exact: true }).click();
    await expect.poll(async () => (await calls(page)).map(([cmd]) => cmd)).toEqual(["share_sheet_put", "share_sheet_open"]);
    const [[, put], [, sheet]] = await calls(page);
    expect(put).toEqual({ name: "20261228_101010.jpg", head: [0xff, 0xd8, 0xff] });
    expect(sheet).toMatchObject({ path: "/cache/share/1/shot.jpg" });
    expect((sheet as { x: number }).x).toBeGreaterThan(0);
  });

  test("a clip plays, and shares once its copy is there; Stop ends it", async ({ page }) => {
    await phoneApp(page);
    await open(page, "/captures?tab=videos");
    await page.getByTestId("clip-preview").click({ timeout: 30_000 });
    await seesTheClip(page);
    await page.keyboard.press("Escape");

    await page.getByTestId("clip-share").click();
    await expect(page.getByTestId("capture-download-figures")).toContainText("25%");
    expect((await calls(page)).map(([cmd]) => cmd)).toEqual(["share_sheet_dir", "transfer_download"]);
    const job = (state: string) =>
      page.evaluate((v) => ((window as unknown as Record<string, unknown>).__job = v), state);
    await job("done");
    await expect.poll(async () => (await calls(page)).at(-1)).toMatchObject([
      "share_sheet_open",
      { path: "/cache/share/2/20261228_111111.webm" },
    ]);

    // Stopped: no sheet, and its copy is removed.
    await job("running");
    await page.getByTestId("clip-share").click();
    await page.getByTestId("capture-download-progress").getByRole("button", { name: "Stop" }).click();
    await expect.poll(async () => (await calls(page)).slice(3).map(([cmd]) => cmd)).toEqual([
      "share_sheet_dir",
      "transfer_download",
      "share_sheet_discard",
    ]);
  });
});
