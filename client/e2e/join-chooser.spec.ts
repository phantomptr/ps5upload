import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";

// "How do you want to play?" on the website's join page (join/JoinChooser), and "Play on my PS5 /
// PS4" by the code PS5Upload Play shows on its home screen (join/Ps5Page ConsoleStep): found on
// the hub by its fingerprint, then handed over sealed (the hub sees a blob only).

const SITE = "https://ps5upload.phantomptr.com";
const HUB = "https://hub.phantomptr.com";
const LOBBY = "L".repeat(22);
const ROOM_LINK = `${SITE}/join/#lobby=${LOBBY}&hub=hub.phantomptr.com&via=rooms&n=Sam&tag=1A2B&pw=1&watch=1`;
const CONSOLE_ROOM = "C".repeat(21) + "h";
const built = (rel: string) => readFile(new URL(`../../${rel}`, import.meta.url), "utf8");

/** The website's join page, its languages, and a hub whose console lookup answers `find`. */
async function serveSite(page: Page, find: () => { status: number; body: unknown }) {
  const html = await built("site/join/index.html");
  await page.route(`${SITE}/**`, async (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === "/join/") return route.fulfill({ contentType: "text/html", body: html });
    if (p.startsWith("/join/lang/")) {
      const body = await built(`site${p}`).catch(() => null);
      return body === null ? route.fulfill({ status: 404, body: "" }) : route.fulfill({ contentType: "application/json", body });
    }
    return route.fulfill({ status: 404, body: "" });
  });
  const asked: string[] = [];
  const headers = { "content-type": "application/json", "access-control-allow-origin": SITE, "cache-control": "no-store" };
  await page.route(`${HUB}/**`, (route) => {
    const u = new URL(route.request().url());
    asked.push(u.pathname + u.search);
    if (u.pathname === "/consoles/find") {
      const a = find();
      return route.fulfill({ status: a.status, headers, body: JSON.stringify(a.body) });
    }
    // The room's status (its key, for the password in the browser).
    return route.fulfill({ status: 200, headers, body: JSON.stringify({ every_s: 60, rooms: {} }) });
  });
  return asked;
}

test("a room link asks how to play, and its PS5 / PS4 step finds the console by its code", async ({ page }) => {
  // The console's key, as PS5Upload Play publishes it.
  let answer: () => { status: number; body: unknown } = () => ({ status: 404, body: { why: "no_console" } });
  const asked = await serveSite(page, () => answer());
  const signals: unknown[] = [];
  await page.routeWebSocket(/hub\.phantomptr\.com\/ws/, (ws) => {
    ws.onMessage((m) => {
      const msg = JSON.parse(String(m)) as { t: string; room?: string; data?: unknown };
      if (msg.t === "join") ws.send(JSON.stringify(msg.room === CONSOLE_ROOM ? { t: "joined", gid: "g1" } : { t: "error", why: "no_room" }));
      if (msg.t === "signal") {
        signals.push(msg.data);
        ws.send(JSON.stringify({ t: "signal", from: "host", data: { invite_ok: true } }));
      }
    });
  });
  await page.goto(ROOM_LINK, { waitUntil: "domcontentloaded" });
  const chooser = page.getByTestId("join-chooser");
  await expect(chooser).toContainText("How do you want to play?", { timeout: 30_000 });
  // The room takes viewers: Watch too.
  await expect(page.getByTestId("choose-watch")).toBeVisible();
  await page.getByTestId("choose-ps5").click();

  const step = page.getByTestId("console-step");
  await expect(step).toContainText("Open PS5Upload Play on your console and type the code on its screen.");
  await expect(page.getByTestId("console-scan")).toContainText("scan the QR code on your TV");
  // The room has a password: asked here, on the phone.
  const send = page.getByTestId("console-send");
  await page.getByTestId("console-code").fill("7km-29p");
  await expect(send).toBeDisabled();
  await page.getByTestId("console-password").fill("couch42");
  await send.click();
  await expect(page.getByTestId("console-note")).toHaveText("That code isn't valid anymore. Look at your TV for the current one.");
  // Only the fingerprint went to the hub, never the code.
  expect(asked.filter((a) => a.startsWith("/consoles/find"))).toEqual(["/consoles/find?k=ao25WCUFi40DNwhIhiTpDg"]);

  answer = () => ({ status: 429, body: { why: "rate_limited", retry_s: 40 } });
  await send.click();
  await expect(page.getByTestId("console-note")).toHaveText("Too many tries. Wait a minute, then try again.");

  // Found: a console whose waiting room is gone (Play not on its home screen).
  const pk = await page.evaluate(async () => {
    const kp = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
    return btoa(String.fromCharCode(...raw)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  });
  answer = () => ({ status: 200, body: { room: "D".repeat(21) + "h", pk } });
  await send.click();
  await expect(page.getByTestId("console-note")).toHaveText("Open PS5Upload Play on your console first.");

  answer = () => ({ status: 200, body: { room: CONSOLE_ROOM, pk } });
  await send.click();
  await expect(page.getByTestId("console-note")).toHaveText("Sent. Look at your TV.");
  // Sealed: the hub relays a blob, no link, password or code.
  expect(signals).toHaveLength(1);
  expect(Object.keys(signals[0] as object)).toEqual(["sealed"]);
  expect(JSON.stringify(signals)).not.toContain("couch42");
  expect(JSON.stringify(signals)).not.toContain("7KM29P");

  // Back to the choice, then Watch: the name step asks to watch.
  await page.getByTestId("console-back").click();
  await page.getByTestId("choose-watch").click();
  await expect(page.getByTestId("join-name-step")).toBeVisible();
  await expect(page.getByTestId("join-go")).toHaveText("Ask to watch");
});

test("the TV's QR code with no room on this phone says what to do first", async ({ page }) => {
  await serveSite(page, () => ({ status: 404, body: { why: "no_console" } }));
  await page.goto(`${SITE}/join/#ps5=${CONSOLE_ROOM}&t=n0nce-AB_9&hub=hub.phantomptr.com`, { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("ps5-need-invite")).toHaveText(
    "Scan your friend's room QR code or open their room link first. Then choose Play on my PS5 / PS4.",
    { timeout: 30_000 },
  );
  // A room code read out by a friend still works from here, under that.
  await expect(page.getByTestId("ps5-code")).toBeVisible();
});
