import { expect, test, type Page } from "@playwright/test";
import { routeEngine } from "./fixtures/engine";

// "Share your screen": from Play to a link to send, for someone on this network or a friend
// elsewhere. It is the phone link's watch link: no room, nothing public, nothing before a press.

const HOST = "192.168.1.100";
const PAD = "http://192.168.1.50:19113/pad#t=00112233445566778899aabbccddeeff";
const NET = "https://ps5upload.phantomptr.com/pad/#room=abc&k=def&fp=AA&hub=hub.phantomptr.com";

async function setUp(page: Page) {
  const calls: string[] = [];
  let starts = 0;
  let open = false;
  let net = false;
  await page.addInitScript((host) => {
    window.localStorage.setItem("ps5upload.host", host);
    window.localStorage.setItem(
      "ps5upload.roster.v1",
      JSON.stringify({ active_id: "p1", profiles: [{ id: "p1", name: "Living room", host, wake_regist_key: "00112233", wake_rp_key: "00".repeat(16) }] }),
    );
  }, HOST);
  await routeEngine(page, (path, req) => {
    if (path === "/api/version") return { version: "14.0.0", caps: {} };
    if (path === "/api/ps5/rp/session") return { host: null };
    if (path.startsWith("/api/join")) {
      if (req.method() === "POST") calls.push(path);
      return { open: false };
    }
    if (!path.startsWith("/api/ps5/rp/pad-link")) return {};
    if (req.method() === "POST") {
      calls.push(path);
      if (path.endsWith("/internet")) net = true;
      else open = (req.postDataJSON() as { open: boolean }).open;
    }
    return {
      open,
      url: open ? PAD : null,
      urls: open ? [PAD] : [],
      internet_invites: true,
      internet: open && net ? { url: NET, state: "hosted", offline: false, peers: [] } : null,
      pads: open ? [{ id: 3, name: "Sam", watch: true }] : [],
      pending: [],
    };
  });
  await page.routeWebSocket(/\/api\/ps5\/rp\/ws/, (ws) => {
    ws.onMessage((m) => {
      if (!(JSON.parse(String(m)) as { host?: string }).host) return;
      starts++;
      ws.send(JSON.stringify({ stage: "first_frame" }));
    });
  });
  return { calls, starts: () => starts };
}

test("before a stream: two choices, one press starts Play and ends in a link to send", async ({ page }) => {
  const s = await setUp(page);
  await page.goto("/play", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Share your screen" }).click({ timeout: 30_000 });
  const panel = page.getByTestId("share-screen-panel");
  await expect(panel.getByTestId("share-just-watch")).toContainText("They see and hear your game.");
  await expect(panel.getByTestId("share-screen-starts")).toContainText("This starts Play on Living room");
  // Opening it starts, opens and sends nothing.
  await page.waitForTimeout(500);
  expect(s.starts()).toBe(0);
  expect(s.calls).toEqual([]);

  await panel.getByRole("button", { name: "Someone on this network" }).click();
  await expect(panel.getByTestId("share-screen-url")).toHaveText(`${PAD}&w=1`, { timeout: 20_000 });
  await expect(panel.getByTestId("share-screen-who-sees")).toContainText("Anyone on your network with this link can watch");
  await expect(panel).toContainText("Nothing to install, for them or on your PS5.");
  await expect(panel.getByTestId("share-screen-watching")).toContainText("Sam");
  expect(s.starts()).toBe(1);
  // This network's link never touches the internet one, and no room is opened.
  expect(s.calls.filter((c) => c.endsWith("/internet") || c.startsWith("/api/join"))).toEqual([]);

  await panel.getByTestId("share-screen-stop").click();
  await expect(panel).toHaveCount(0);
  await expect(page.getByTestId("rp-stop").first()).toBeAttached();
});

test("while playing, for a friend elsewhere: the internet watch link, and who can see it", async ({ page }) => {
  const s = await setUp(page);
  // What a button on another screen opens.
  await page.goto("/play", { waitUntil: "domcontentloaded" });
  await page.getByTestId("rp-start").click({ timeout: 30_000 });
  await expect(page.getByTestId("rp-stop").first()).toBeAttached();
  await page.getByTestId("share-screen-open").click();
  const panel = page.getByTestId("share-screen-panel");
  await expect(panel.getByTestId("share-screen-starts")).toHaveCount(0);
  await panel.getByRole("button", { name: "A friend somewhere else" }).click();
  await expect(panel.getByTestId("share-screen-url")).toHaveText(`${NET}&w=1`, { timeout: 15_000 });
  await expect(panel.getByTestId("share-screen-who-sees")).toContainText("nobody sees anything until you press Allow");
  expect(s.starts()).toBe(1);
  expect(s.calls.filter((c) => c.startsWith("/api/join"))).toEqual([]);
});

test("Play together goes on to the Play Room's screen, and opens nothing by itself", async ({ page }) => {
  const s = await setUp(page);
  await page.goto("/play?share=1", { waitUntil: "domcontentloaded" });
  await page.getByTestId("share-play-together-go").click({ timeout: 30_000 });
  await expect(page.getByTestId("share-screen-panel")).toHaveCount(0);
  await expect(page.getByTestId("pt-start-invite")).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(500);
  expect(s.starts()).toBe(0);
  expect(s.calls.filter((c) => !c.startsWith("/api/join/status"))).toEqual([]);
});

test("a link from another screen opens the panel and does nothing else", async ({ page }) => {
  const s = await setUp(page);
  await page.addInitScript(() => window.localStorage.setItem("ps5upload.play.tab", "rooms"));
  await page.goto("/play?share=1", { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("share-screen-near")).toBeVisible({ timeout: 30_000 });
  await expect(page).toHaveURL(/\/play$/);
  await page.waitForTimeout(500);
  expect(s.starts()).toBe(0);
  expect(s.calls).toEqual([]);
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 360, height: 800 }, hasTouch: true, isMobile: true });
  test("it is in the stream's menu, by its name, and the panel fits", async ({ page }) => {
    await setUp(page);
    await page.goto("/play", { waitUntil: "domcontentloaded" });
    await page.getByTestId("rp-start").click({ timeout: 30_000 });
    await page.getByTestId("rp-more").click();
    await expect(page.getByTestId("rp-menu-share")).toHaveText("Share your screen");
    await page.getByTestId("rp-menu-share").click();
    await page.getByTestId("share-screen-near").click();
    await expect(page.getByTestId("share-screen-url")).toBeVisible();
    const box = (await page.getByTestId("share-screen-panel").boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(360);
  });
});
