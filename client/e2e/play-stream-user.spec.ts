import { expect, test, type Page } from "@playwright/test";
import { routeEngine } from "./fixtures/engine";

// #1041: a pairing belongs to one PS5 user, and Play always streams as it. To play on the couch
// while friends watch or join, the stream runs as a second paired user. Play names the user it
// streams as, Set up has a guide that pairs another one (it sees the switch on the PS5 by itself),
// the room panel warns when the PS5's user is the stream's own, and the end says so when that
// user was picked on the PS5. A fake engine throughout; nothing plays sound.

const HOST = "192.168.1.100";
const R1 = "11111111111111111111111111111111";
const K1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const R2 = "22222222222222222222222222222222";
const K2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const MAIN = "AAAAAAAAAAE=";
const SECOND = "AAAAAAAAAAI=";
const SHOTS = process.env.SHOTS_1041 ?? "";

const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: false });
};

/** The console's readiness with `acct` (uid `uid`) in front. */
const front = (acct: string, uid: number) => ({
  fw_magic: 0x13600000,
  has_per_user: 1,
  foreground_uid: uid,
  account_uid: uid,
  account_via: "foreground",
  user_slot: 1,
  account_id_b64: acct,
  account_id_raw: 1,
  account_type: "np",
  service_enabled: 1,
  user_enabled: 1,
  symbols_ok: 1,
  registry_err: 0,
  fg_rc: 0,
  login_rc: 0,
  login_count: 1,
});

/** Living room paired as Alice (the main user), or with keys only (a pairing kept from before
 *  users had names). */
async function seed(page: Page, named = true) {
  await page.addInitScript(
    ([host, named, keys]) => {
      window.localStorage.setItem("ps5upload.host", host);
      window.localStorage.setItem(
        "ps5upload.roster.v1",
        JSON.stringify({
          active_id: "p1",
          profiles: [
            {
              id: "p1",
              name: "Living room",
              host,
              wake_regist_key: keys.r,
              wake_rp_key: keys.k,
              ...(named
                ? { rp_users: [{ account_id: keys.a, name: "Alice", wake_regist_key: keys.r, wake_rp_key: keys.k }] }
                : {}),
            },
          ],
        }),
      );
    },
    [HOST, named, { r: R1, k: K1, a: MAIN }] as const,
  );
}

async function engine(page: Page) {
  const c = { readiness: front(MAIN, 0x10000001) as Record<string, unknown>, pairs: 0 };
  await routeEngine(page, (path) => {
    if (path === "/api/version") return { version: "13.0.19", caps: {} };
    if (path === "/api/ps5/status") return { ok: true };
    if (path === "/api/ps5/rp/session") return { host: null };
    if (path === "/api/ps5/remoteplay/readiness") return c.readiness;
    if (path === "/api/profile/info")
      return {
        ok: true,
        uid: 0x10000001,
        uid_hex: "0x10000001",
        username: "Alice",
        users: [{ uid: 0x10000001, uid_hex: "0x10000001", username: "Alice" }],
        slots: [{ slot: 1, name: "Alice", type: "np", flags: 4098, id: "0x0000000000000001", activated: true, offline_activated: true }],
      };
    if (path === "/api/profile/np/state")
      return {
        ok: true, slot: 1, uid: 0x10000001, backup: false, backup_slot: 0, online_id: "alice_ps",
        dob: "1983-04-12", auth_dat: true, config_dat: true, sub_account: 0, offline_adult: 1, age: 43, login_flag: 1,
      };
    if (path === "/api/ps5/process/list") return { truncated: false, processes: [] };
    if (path === "/api/ps5/list-dir") return { entries: [] };
    if (path === "/api/ps5/power/pair") {
      c.pairs++;
      return {
        credential: "1234567890",
        regist_key: R2,
        rp_key: K2,
        nickname: "PS5-Living",
        mac: "",
        account_id_b64: SECOND,
        account_via: "foreground",
        user_name: "Bob",
      };
    }
    return {};
  });
  return c;
}

test("Play names the user it streams as, and the guide pairs a second one, keeping the first", async ({ page }) => {
  await seed(page);
  const c = await engine(page);
  await page.goto("/play", { waitUntil: "domcontentloaded" });
  const label = page.getByTestId("rp-streams-as");
  await expect(label).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("rp-streams-as-name")).toHaveText("Alice");
  await shot(page, "1-play-streams-as");

  // Stream as another user… opens Set up at the guide.
  await page.getByTestId("rp-streams-as-other").click();
  await expect(page).toHaveURL(/\/play\/setup\?add=user$/);
  const guide = page.getByTestId("rp-add-user");
  await expect(guide).toBeVisible();
  // Alice is in front on the PS5 and already paired: the first step asks to switch.
  await expect(guide).toHaveAttribute("data-state", "paired_in_front", { timeout: 20_000 });
  await expect(guide.getByTestId("rp-add-user-status")).toHaveText(
    "Alice is in use on the PS5, and is already paired. Switch to the other user.",
  );
  await expect(guide.getByTestId("rp-add-user-step-switch")).toHaveAttribute("data-done", "no");
  await shot(page, "2-guide-switch");

  // Bob signs in on the PS5: the guide sees it on its own.
  c.readiness = front(SECOND, 0x10000002);
  await expect(guide).toHaveAttribute("data-state", "new_in_front", { timeout: 20_000 });
  await expect(guide.getByTestId("rp-add-user-step-switch")).toHaveAttribute("data-done", "yes");
  await shot(page, "3-guide-new-user");

  // Pair: Bob joins, Alice stays, and Play now streams as Bob.
  await guide.getByTestId("rp-add-user-pair").click();
  await expect(guide).toHaveAttribute("data-state", "added", { timeout: 20_000 });
  await expect(guide.getByTestId("rp-add-user-status")).toContainText("Play now streams as Bob.");
  expect(c.pairs).toBe(1);
  const pairStep = page.locator('[data-step="pair"] > button');
  if ((await pairStep.getAttribute("aria-expanded")) !== "true") await pairStep.click();
  await expect(page.getByTestId("rp-paired-user")).toHaveCount(2);
  await shot(page, "4-guide-paired");

  // Closing it leaves Set up as it was.
  await guide.getByTestId("rp-add-user-close").click();
  await expect(page).toHaveURL(/\/play\/setup$/);
  await expect(guide).toHaveCount(0);

  // Back on Play, with two users, Play as names Bob and the way to another user stays.
  await page.getByRole("navigation").first().locator('a[href="/play"]').first().click();
  await expect(page.getByTestId("rp-play-as")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("rp-play-as")).toHaveValue(R2);
  await expect(page.getByTestId("rp-streams-as-name")).toHaveCount(0);
  await expect(page.getByTestId("rp-streams-as-other")).toBeVisible();
});

test("an older pairing with no user name: no label, the way to another user stays", async ({ page }) => {
  await seed(page, false);
  await engine(page);
  await page.goto("/play", { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("rp-streams-as-other")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("rp-streams-as-name")).toHaveCount(0);
});

test("the room warns before the couch, and the end says the stream's own user was picked", async ({ page }) => {
  await seed(page);
  await engine(page);
  // Hosting from the couch: no picture on this device.
  await page.addInitScript(() => {
    window.localStorage.setItem("ps5upload.rp_prefs.v1", JSON.stringify({ pictureHere: false }));
  });
  const starts: Record<string, unknown>[] = [];
  const socket: { end: (() => void) | null } = { end: null };
  await page.routeWebSocket(/\/api\/ps5\/rp\/ws/, (ws) => {
    ws.onMessage((m) => {
      const msg = JSON.parse(String(m)) as Record<string, unknown>;
      if (!("host" in msg)) return;
      starts.push(msg);
      ws.send(JSON.stringify({ stage: "first_frame" }));
      ws.send(JSON.stringify({ picture: false }));
      // The engine saw Alice, the stream's own user, in front on the PS5 at the start.
      ws.send(JSON.stringify({ stage: "stats", stats: {}, same_user_in_front: true }));
      socket.end = () => {
        ws.send(JSON.stringify({ stage: "ended", reason: "Server shutting down", same_user: "picked" }));
        void ws.close({ code: 1000, reason: "ended" });
      };
    });
  });
  await page.goto("/play", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Play", exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("rp-streams-as-name")).toHaveText("Alice");
  await page.getByTestId("rp-start").click();
  await expect(page.getByTestId("rp-toolbar")).toContainText("Living room", { timeout: 20_000 });
  // The start says which account the pairing is for.
  await expect.poll(() => starts[0]?.account_id).toBe(MAIN);
  // No room or Go live open: nothing to warn about yet.
  await expect(page.getByTestId("rp-same-user")).toHaveCount(0);
  await page.getByTestId("rp-toolbar").hover();
  await page.getByTestId("rp-together").click();
  const warn = page.getByTestId("rp-same-user");
  await expect(warn).toBeVisible({ timeout: 10_000 });
  await expect(warn).toContainText("You're signed in on the PS5 as Alice, the same user this stream uses.");
  // Only a note: Stop and everything else stay usable.
  await expect(page.getByTestId("rp-same-user-other")).toBeEnabled();
  await warn.scrollIntoViewIfNeeded();
  await shot(page, "5-room-heads-up");

  // Alice is picked on the couch: the PS5 ends the stream, and Play says so.
  socket.end!();
  const end = page.getByRole("alert").filter({ hasText: "Alice was picked on the PS5" });
  await expect(end).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId("rp-err-same-user-other")).toBeVisible();
  await end.scrollIntoViewIfNeeded();
  await shot(page, "6-end-same-user");
  await page.getByTestId("rp-err-same-user-other").click();
  await expect(page).toHaveURL(/\/play\/setup\?add=user$/);
  await expect(page.getByTestId("rp-add-user")).toBeVisible();
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("the label and the guide fit a phone", async ({ page }) => {
    await seed(page);
    await engine(page);
    await page.goto("/play", { waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("rp-streams-as-name")).toHaveText("Alice", { timeout: 30_000 });
    const noSideScroll = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
    expect(await noSideScroll()).toBe(true);
    await shot(page, "7-phone-play");
    await page.getByTestId("rp-streams-as-other").click();
    const guide = page.getByTestId("rp-add-user");
    await expect(guide).toHaveAttribute("data-state", "paired_in_front", { timeout: 20_000 });
    expect(await noSideScroll()).toBe(true);
    await guide.scrollIntoViewIfNeeded();
    await shot(page, "8-phone-guide");
  });
});
